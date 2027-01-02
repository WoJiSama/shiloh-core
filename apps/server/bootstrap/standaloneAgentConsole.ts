import { createHash } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { types } from 'node:util'
import type { AgentBindingSnapshot } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, MAX_INSTALLED_CONSOLE_SERVICES } from '../../../packages/core/contracts/agentConsole.js'
import type {
  PublicMessage, AgentConsoleAuthAction, AgentConsoleContext, AgentConsoleCredentials, AgentConsoleGuard, AgentConsoleJson,
  AgentConsoleMethod, AgentConsolePorts, AgentConsolePrincipal, AgentConsoleRequest, AgentConsoleResponse, AgentConsoleService,
} from '../../../packages/core/contracts/agentConsole.js'
import { serveFrontend } from '../modules/platform/infrastructure/console/frontendStatic.js'
import { agentBindingToken, agentConversationKey, conversationAddressKey, decodeAgentConversationKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import { createSynchronousGuard } from '../modules/runtime/domain/synchronousGuard.js'

const statuses = { validation_error: 422, idempotency_key_conflict: 409, invalid_state_transition: 409,
  workflow_frozen_conflict: 409, task_not_found: 404, user_has_tasks: 409, user_is_submitter: 409, user_has_unresolved_work: 409, unauthorized: 401, forbidden: 403, invalid_request: 400, conflict: 409, unavailable: 503,
  not_found: 404, method_not_allowed: 405, body_too_large: 413, request_failed: 500, commit_outcome_unknown: 503, configuration_recovery_required: 503, candidate_stale: 409 } as const
function publicError(req:http.IncomingMessage,code:keyof typeof statuses) {
  if (req.headers['x-shiloh-messages']!=='1') return {error:code}
  const message:PublicMessage={code,params:{},retryable:code==='unavailable'}
  return {error:code,message}
}
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const authActions = new Set(['setup', 'register', 'login', 'logout', 'password'])
const selectors = new Set(['scopeKey', 'bindingToken'])
const securityHeaders = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const sseEventName = /^[a-zA-Z0-9_.:-]{1,64}$/u
const maximumBody = 20 * 1024 * 1024
const maximumRequestBody = 60 * 1024 * 1024
const fail = (code: ConstructorParameters<typeof AgentConsoleError>[0]): never => { throw new AgentConsoleError(code) }
export const standardReadinessPath = '/api/internal/readiness'

function directLoopback(req: http.IncomingMessage): boolean {
  const loopback = (address?: string) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  return loopback(req.socket.localAddress) && loopback(req.socket.remoteAddress) &&
    /^(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/u.test(req.headers.host ?? '') &&
    !['origin', 'forwarded', 'via'].some(name => Object.hasOwn(req.headers, name)) &&
    !Object.keys(req.headers).some(name => name.startsWith('x-forwarded-'))
}

function plain(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return fail('invalid_request')
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !field || !Object.hasOwn(field, 'value')) return fail('invalid_request')
    result[key] = field.value
  }
  return result
}

function token(input: unknown, limit = 4096): string {
  if (typeof input !== 'string' || !input || input.length > limit || input.trim() !== input || /[\u0000-\u001f\u007f-\u009f]/u.test(input)) return fail('invalid_request')
  return input
}

function bindingCopy(input: AgentBindingSnapshot): AgentBindingSnapshot {
  const row = plain(input), target = plain(row.target), account = plain(target.account)
  const result = { source: row.source, id: token(row.id), revision: token(row.revision), agentId: token(row.agentId, 64),
    personaId: token(row.personaId, 128), connectionId: token(row.connectionId, 64),
    target: { account: { platform: token(account.platform, 64), namespace: token(account.namespace, 128), id: token(account.id, 128) },
      kind: target.kind, id: token(target.id, 128) } }
  if (result.source !== 'configured' || typeof result.target.kind !== 'string') return fail('conflict')
  const scope = decodeAgentConversationKey(agentConversationKey(result as AgentBindingSnapshot))
  if (!scope || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(result.connectionId)) return fail('conflict')
  return Object.freeze({ ...result, source: 'configured', target: Object.freeze({ ...scope.target, account: Object.freeze(scope.target.account) }) })
}

function principalCopy(input: AgentConsolePrincipal): AgentConsolePrincipal {
  const row = plain(input)
  if (row.via !== 'session' && row.via !== 'token' || row.username !== null && typeof row.username !== 'string') return fail('unauthorized')
  return Object.freeze({ id: token(row.id, 256), username: row.username === null ? null : token(row.username, 256), via: row.via })
}

function credentialValues(credentials?: AgentConsoleCredentials, issuedCookie?: string): string[] {
  const values = credentials?.token ? [credentials.token] : []
  for (const part of [...(credentials?.cookie.split(';') ?? []), ...(issuedCookie ? [issuedCookie.split(';')[0]!] : [])]) {
    const offset = part.indexOf('=')
    if (offset < 1) continue
    const value = part.slice(offset + 1).trim()
    if (value.length >= 8) {
      values.push(value)
      try { values.push(decodeURIComponent(value)) } catch { /* The opaque raw value is still filtered. */ }
    }
  }
  return values
}

function bodySecrets(input: unknown, privateField = false, output: string[] = [], depth = 0): string[] {
  if (depth > 32) return fail('invalid_request')
  if (typeof input === 'string') { if (privateField && input) output.push(input); return output }
  if (Array.isArray(input)) { for (const value of input) bodySecrets(value, privateField, output, depth + 1); return output }
  if (input && typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      bodySecrets(value, privateField || /(?:^|[._-])(?:private[-_]?key|api[-_]?key|access[-_]?token|token|password|oldPassword|newPassword|secret|secrets|cookie|authorization)$/iu.test(key), output, depth + 1)
    }
  }
  return output
}

function exposesCredential(body: string | Uint8Array, credentials?: AgentConsoleCredentials, issuedCookie?: string, submitted: readonly string[] = []): boolean {
  const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8')
  return [...credentialValues(credentials, issuedCookie), ...submitted].some(value => text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1)))
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  if (req.headers['content-length'] !== undefined && (!/^[0-9]+$/u.test(req.headers['content-length']) || Number(req.headers['content-length']) > limit)) {
    req.resume(); return fail('body_too_large')
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0, exceeded = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) { if (!exceeded) { exceeded = true; chunks.length = 0; reject(new AgentConsoleError('body_too_large')) }; return }
      if (!exceeded) chunks.push(chunk)
    })
    req.once('end', () => { if (!exceeded) resolve(Buffer.concat(chunks)) })
    req.once('error', () => reject(new AgentConsoleError('invalid_request')))
    req.once('aborted', () => reject(new AgentConsoleError('invalid_request')))
  })
}

function jsonBody(bytes: Buffer, contentType: string): Record<string, AgentConsoleJson> {
  if (!bytes.length) return Object.create(null) as Record<string, AgentConsoleJson>
  if (!/^application\/json(?:\s*;|$)/iu.test(contentType)) return fail('invalid_request')
  try { return plain(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) as Record<string, AgentConsoleJson> }
  catch { return fail('invalid_request') }
}

function taskBody(bytes: Buffer, contentType: string) {
  try {
    const body = jsonBody(bytes, contentType)
    // Reject submitted credentials before persistence, including nested attachment metadata.
    if (bodySecrets(body).length) return fail('validation_error')
    return body
  } catch (error) {
    if (error instanceof AgentConsoleError) return fail('validation_error')
    throw error
  }
}

function compile(service: AgentConsoleService) {
  if (!/^[a-z][a-z0-9.-]{0,127}$/u.test(service.operation) || !methods.has(service.method) ||
      !['global', 'conversation'].includes(service.scope) || !/^\/(?:api|shiloh|img)\//u.test(service.path) ||
      /[?#\\\u0000-\u0020]/u.test(service.path) || service.path === '/api/auth' || service.path.startsWith('/api/auth/') ||
      service.path === '/api/bindings' || service.path.startsWith('/api/bindings/') || service.path.endsWith('/') ||
      service.body !== undefined && !['json', 'bytes'].includes(service.body) ||
      service.method === 'GET' && service.body !== undefined ||
      service.handle !== undefined && typeof service.handle !== 'function' ||
      service.maxBodyBytes !== undefined && (!Number.isSafeInteger(service.maxBodyBytes) || service.maxBodyBytes < 1 ||
        service.maxBodyBytes > (service.body === 'bytes' ? maximumRequestBody : maximumBody))) throw new Error('控制台服务定义无效')
  const params = new Set<string>()
  const segments = service.path.split('/').slice(1).map(segment => {
    if (!segment || segment === '.' || segment === '..' || segment.includes('%')) throw new Error('控制台服务路径无效')
    if (!segment.startsWith(':')) return { literal: segment }
    const name = segment.slice(1)
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(name) || params.has(name)) throw new Error('控制台服务路径参数无效')
    params.add(name)
    return { param: name }
  })
  return { service: Object.freeze({ ...service }), segments }
}

/** HTTP only: services own durable state, current authorization, config CAS and native dispatch. */
export function createStandaloneAgentConsole(options: AgentConsolePorts & {
  frontendDir: string; host?: string; port?: number
  standardReadiness?: boolean
  externalTasks?: (secret: string, request: AgentConsoleRequest, guard: AgentConsoleGuard) =>
    Promise<{ kind: 'json'; value: AgentConsoleJson; status: number }>
  channelInbound?: (nodeId: string, headers: http.IncomingHttpHeaders, raw: Buffer, signal: AbortSignal) => Promise<void>
  workflowGithub?: (request: http.IncomingMessage, raw: Buffer, workflowId: string) => Promise<void>
  workflowQuota?: (raw:Buffer, signature:string|undefined)=>Promise<void>
  cliConfig?: ReturnType<typeof import('./cliConfigSync.js').createCliConfigSync>
  petUpload?: (req:http.IncomingMessage,body:Record<string,AgentConsoleJson>)=>Promise<{attachmentId:string}>
  cliBriefing?: (req:http.IncomingMessage, body:Record<string, AgentConsoleJson>) => AgentConsoleJson | Promise<AgentConsoleJson>
  secureBriefing?: (req:http.IncomingMessage) => boolean
  secureNodeRead?: (req: http.IncomingMessage) => boolean
  modelProxyHost?: () => string | undefined
  channelActions?: Pick<ReturnType<typeof import('./channelApprovalActions.js').createChannelApprovalActions>,'receive'>
  automation?: ReturnType<typeof import('./standaloneAutomation.js').createStandaloneAutomation>
  consoleTransfers?: (principal:AgentConsolePrincipal,guard:AgentConsoleGuard)=>Promise<Pick<ReturnType<typeof import('./standaloneTransfers.js').createStandaloneTransfers>,'handle'>>
  transfers?: Pick<ReturnType<typeof import('./standaloneTransfers.js').createStandaloneTransfers>,'handle'>
  enrollment?: {
    secure?(req: http.IncomingMessage, consoleSession?: boolean): boolean
    bind(address: string, port: number): void
    receive(path: string, req: http.IncomingMessage, data: AgentConsoleJson): AgentConsoleJson | Promise<AgentConsoleJson>
  }
  onRequestFailure?(status: number, code: string): void
}) {
  function currentGuard(signal: AbortSignal, isCurrent: () => boolean): AgentConsoleGuard {
    return createSynchronousGuard(signal, () => {
      if (!isCurrent()) fail('conflict')
    }, () => fail('conflict'))
  }
  const host = options.host ?? '127.0.0.1', port = options.port ?? 8787
  if (!host || /[\u0000-\u0020\u007f]/u.test(host) || !Number.isSafeInteger(port) || port < 0 || port > 65535 || !path.isAbsolute(options.frontendDir)) throw new Error('控制台监听地址或前端目录无效')
  if (!Array.isArray(options.services) || options.services.length > MAX_INSTALLED_CONSOLE_SERVICES) throw new Error('控制台服务数量无效')
  const supplied = options.services.map(compile)
  const installed = new Map(supplied.map(route => [route.service.operation, route]))
  if (installed.size !== supplied.length) throw new Error('控制台服务操作重复')
  for (const definition of AGENT_CONSOLE_SERVICES) {
    const current = installed.get(definition.operation)
    if (!current) installed.set(definition.operation, compile(definition))
    else if (current.service.path !== definition.path || current.service.method !== definition.method || current.service.scope !== definition.scope ||
        current.service.body !== definition.body) throw new Error('控制台服务不能改变已有操作的路径或权限范围')
  }
  const routes = [...installed.values()], keys = routes.map(route => `${route.service.method} ${route.segments.map(segment => segment.literal ?? ':').join('/')}`)
  if (new Set(keys).size !== keys.length) throw new Error('控制台服务路径重复')
  const lifetime = new AbortController()
  let closing: Promise<void> | undefined
  let listening: Promise<AddressInfo> | undefined
  const active = new Set<AbortController>()
  const authorityCurrent = () => {
    try { return !lifetime.signal.aborted && !options.authority.signal.aborted && options.authority.isCurrent() === true }
    catch { return false }
  }
  const bindingCurrent = (binding: AgentBindingSnapshot) => {
    try {
      const live = options.bindings.resolve(binding.target)
      return !!live && agentBindingToken(live) === agentBindingToken(binding) && agentConversationKey(live) === agentConversationKey(binding) &&
        conversationAddressKey(live.target) === conversationAddressKey(binding.target)
    } catch { return false }
  }
  function hostGuard(signal: AbortSignal): AgentConsoleGuard {
    return currentGuard(signal, () => !signal.aborted && authorityCurrent())
  }
  function send(res: http.ServerResponse, status: number, body: string | Uint8Array, contentType: string, failureCode: string | false = 'console_http_error') {
    if (res.destroyed || res.writableEnded) return
    if (status >= 500 && failureCode) {
      try { options.onRequestFailure?.(status, failureCode) } catch { /* Diagnostics do not affect the response. */ }
    }
    res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store', ...securityHeaders,
      'content-length': Buffer.byteLength(body) })
    res.end(body)
  }
  function json(res: http.ServerResponse, value: AgentConsoleJson, status = 200, credentials?: AgentConsoleCredentials, guard?: AgentConsoleGuard, submitted?: readonly string[]) {
    const serialized = JSON.stringify(value)
    if (serialized === undefined || Buffer.byteLength(serialized) > maximumBody ||
        exposesCredential(serialized, credentials, undefined, submitted) || !options.allowsResponse(serialized, 'application/json')) fail('request_failed')
    guard?.ensureCurrent()
    send(res, status, serialized, 'application/json; charset=utf-8')
  }
  async function handle(req: http.IncomingMessage, res: http.ServerResponse, controller: AbortController) {
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.length > 16_384) return fail('invalid_request')
    const url = new URL(req.url, 'http://console.invalid')
    if (url.hash || /%(?:2f|5c|00)/iu.test(url.pathname) || url.pathname.includes('\\')) return fail('invalid_request')
    if (options.standardReadiness && url.pathname === standardReadinessPath) {
      if (req.url !== standardReadinessPath || !directLoopback(req)) return fail('not_found')
      if (req.method !== 'GET') return fail('method_not_allowed')
      const ready = authorityCurrent()
      return send(res, ready ? 200 : 503, JSON.stringify({ ready, pid: process.pid, hostMode: 'standard' }), 'application/json; charset=utf-8', false)
    }
    const setupTicket = req.headers['x-shiloh-setup-ticket']
    if (setupTicket !== undefined && (typeof setupTicket !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(setupTicket) ||
        req.method !== 'POST' || req.url !== '/api/auth/setup')) return fail('invalid_request')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers['sec-fetch-site'] === 'cross-site') return fail('forbidden')
      if (req.headers.origin !== undefined) {
        let origin: URL
        try { origin = new URL(req.headers.origin) } catch { return fail('forbidden') }
        if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host) return fail('forbidden')
      }
    }
    if (url.pathname==='/device/v2/cli-config') {
      if (!options.cliConfig || !options.enrollment || req.method!=='POST' || req.url!==url.pathname) return fail('not_found')
      if (!options.enrollment.secure?.(req) || req.headers['x-console-token']) return fail('forbidden')
      const execution=options.execution
      const signal=AbortSignal.any([controller.signal,lifetime.signal,options.authority.signal,...execution?[execution.signal]:[]])
      const guard=currentGuard(signal,()=>authorityCurrent() && (!execution||execution.isCurrent()))
      const body=jsonBody(await readBody(req,2048),req.headers['content-type']??'')
      guard.ensureCurrent()
      return json(res,options.cliConfig.receive(req,body),200,undefined,guard)
    }
    if (url.pathname==='/device/v2/pet/attachments') {
      if (!options.petUpload || req.method!=='POST'||req.url!==url.pathname) return fail('not_found')
      if(!options.secureBriefing?.(req)||req.headers.origin||req.headers.cookie||req.headers['x-console-token']||!authorityCurrent()) return fail('forbidden')
      const bytes=await readBody(req,8*1024*1024+2048)
      try {
        if(!authorityCurrent()) return fail('forbidden')
        const result=await options.petUpload(req,jsonBody(bytes,req.headers['content-type']??''))
        if(!authorityCurrent()) return fail('forbidden')
        return json(res,result)
      } finally {bytes.fill(0)}
    }
    if (url.pathname === '/device/v2/cli-briefing') {
      if (!options.cliBriefing || req.method !== 'POST' || req.url !== url.pathname) return fail('not_found')
      if (!(options.secureBriefing?.(req) ?? options.enrollment?.secure?.(req)) || req.headers.origin || req.headers.cookie || req.headers['x-console-token']) return fail('forbidden')
      const execution = options.execution
      const signal = AbortSignal.any([controller.signal,lifetime.signal,options.authority.signal,...execution ? [execution.signal] : []])
      const guard = currentGuard(signal, () => authorityCurrent() && (!execution || execution.isCurrent()))
      const bytes = await readBody(req, 2048)
      try {
        const body = jsonBody(bytes, req.headers['content-type'] ?? '')
        guard.ensureCurrent()
        return json(res, await options.cliBriefing(req, body), 200, undefined, guard)
      } finally { bytes.fill(0) }
    }
    if (url.pathname.startsWith('/workflow/v1/')) {
      if (req.url==='/workflow/v1/quota' && req.method==='POST' && options.workflowQuota) {
        const signature=req.headers['x-shiloh-quota-signature']
        if (typeof signature!=='string' || req.headers.origin || req.headers.cookie || req.headers.authorization ||
          req.headers['x-console-token'] || !authorityCurrent() || options.execution && !options.execution.isCurrent()) return fail('forbidden')
        const raw=await readBody(req,2048)
        try {
          await options.workflowQuota(raw,signature)
          return json(res,{accepted:true})
        } catch {return fail('forbidden')} finally {raw.fill(0)}
      }
      const id=/^\/workflow\/v1\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/github$/u.exec(url.pathname)?.[1]
      if (!options.workflowGithub || !id || req.url!==url.pathname || req.method!=='POST') return fail('not_found')
      if (req.headers.origin || req.headers.authorization || req.headers.cookie || req.headers['x-console-token']) return fail('forbidden')
      const raw=await readBody(req,256*1024)
      try {
        if (!authorityCurrent() || options.execution && !options.execution.isCurrent()) return fail('conflict')
        await options.workflowGithub(req,raw,id)
        return json(res,{accepted:true})
      } catch {return fail('forbidden')} finally {raw.fill(0)}
    }
    if (url.pathname.startsWith('/channel/v1/')) {
      const inbound = /^\/channel\/v1\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})\/inbound$/u.exec(url.pathname)?.[1]
      if (inbound && options.channelInbound && req.url === url.pathname && req.method === 'POST') {
        if (req.headers.origin || req.headers.authorization || req.headers.cookie || req.headers['x-console-token'] ||
            !/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) return fail('forbidden')
        const signal = AbortSignal.any([controller.signal, lifetime.signal, options.authority.signal, AbortSignal.timeout(60000)])
        const raw = await readBody(req, 16384)
        try {
          if (!authorityCurrent() || options.execution && !options.execution.isCurrent()) return fail('conflict')
          await options.channelInbound(inbound, req.headers, raw, signal)
          return json(res, { accepted: true })
        } catch (error) {
          if (error instanceof AgentConsoleError && (error.code === 'unavailable' || error.code === 'commit_outcome_unknown')) return fail(error.code)
          return fail('forbidden')
        } finally { raw.fill(0) }
      }
      const source = /^\/channel\/v1\/([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})\/action$/u.exec(url.pathname)?.[1]
      if (!options.channelActions || !source || req.url !== url.pathname || req.method !== 'POST') return fail('not_found')
      if (!options.enrollment?.secure?.(req) || req.headers.authorization || req.headers.cookie ||
          req.headers.origin || req.headers['x-console-token']) return fail('forbidden')
      if (!/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) return fail('invalid_request')
      const execution = options.execution
      const signal = AbortSignal.any([controller.signal,lifetime.signal,options.authority.signal,...execution ? [execution.signal] : []])
      const guard = currentGuard(signal, () => authorityCurrent() && (!execution || execution.isCurrent()))
      const raw = await readBody(req,4096)
      try {
        guard.ensureCurrent()
        return json(res,await options.channelActions.receive(source,req,raw,guard),200,undefined,guard)
      } finally { raw.fill(0) }
    }
    if (url.pathname.startsWith('/hooks/')) {
      const endpoint = /^\/hooks\/([a-zA-Z0-9_-]{1,64})$/u.exec(url.pathname)
      if (!options.automation || !endpoint || req.method!=='POST' || req.url!==url.pathname) return fail('not_found')
      const execution=options.execution
      const signal=AbortSignal.any([controller.signal,lifetime.signal,options.authority.signal,...execution?[execution.signal]:[]])
      const guard=currentGuard(signal,()=>authorityCurrent() && (!execution||execution.isCurrent()))
      const status=await options.automation.receive(req,endpoint[1]!,limit=>readBody(req,limit),guard)
      return send(res,status,status===202?'{"accepted":true}':'{"accepted":false}','application/json; charset=utf-8')
    }
    async function transfer(prefix:string, permission:AgentConsoleGuard, consoleId?:string, credentials?:AgentConsoleCredentials) {
      if (!options.transfers || req.url!==url.pathname || !req.url.startsWith(prefix+'/')) return fail('not_found')
      const service=consoleId && options.consoleTransfers ? await options.consoleTransfers(principal,permission) : options.transfers
      permission.ensureCurrent()
      return service.handle({req,res,path:url.pathname.slice(prefix.length),guard:permission,
        ...(consoleId===undefined?{}:{consoleId}),
        read:async limit=>{
          const data=jsonBody(await readBody(req,limit),req.headers['content-type']??'')
          if (exposesCredential(JSON.stringify(data),credentials)) return fail('forbidden')
          return data
        },
        reply:value=>json(res,value,200,credentials,permission),
      })
    }
    if (url.pathname.startsWith('/device/v2/files') || url.pathname==='/device/v2/clipboard' || url.pathname==='/device/v2/direct') {
      const execution=options.execution
      const signal=AbortSignal.any([controller.signal,lifetime.signal,options.authority.signal,...execution?[execution.signal]:[]])
      return transfer('/device/v2',currentGuard(signal,()=>authorityCurrent() && (!execution||execution.isCurrent())))
    }
    if (options.enrollment && ['/device/v2/enroll','/device/v2/enrollment-status','/device/v2/profiles/report'].includes(url.pathname)) {
      if (req.method !== 'POST' || req.url !== url.pathname) return fail('invalid_request')
      const guard = hostGuard(AbortSignal.any([controller.signal, lifetime.signal, options.authority.signal]))
      const bytes = await readBody(req, 2048)
      guard.ensureCurrent()
      try {
        const value = await options.enrollment.receive(url.pathname, req, jsonBody(bytes, req.headers['content-type'] ?? ''))
        guard.ensureCurrent()
        return json(res, value, 200, undefined, guard)
      } finally { bytes.fill(0) }
    }
    const business = /^\/api\/(?:tasks(?:\/|$)|external\/tasks(?:\/|$)|platform\/(?:roles|external-clients)$)/u.test(url.pathname)
    const query: Record<string, string> = Object.create(null)
    for (const [key, value] of url.searchParams) {
      if (Object.hasOwn(query, key) || key.length > 128 || value.length > 8192) return fail(business ? 'validation_error' : 'invalid_request')
      query[key] = value
    }
    const idempotency = req.headersDistinct['idempotency-key']
    if (business && idempotency && idempotency.length !== 1) return fail('validation_error')
    const key = business && idempotency?.[0] ? { idempotencyKey: idempotency[0] } : {}
    if (url.pathname === '/api/external/tasks' || url.pathname.startsWith('/api/external/tasks/')) {
      if (!options.externalTasks) return fail('not_found')
      const bearer = /^Bearer ([a-zA-Z0-9_.-]{1,256})$/iu.exec(req.headers.authorization ?? '')
      if (!bearer || req.headersDistinct.authorization?.length !== 1 || req.headers.cookie !== undefined ||
          req.headers['x-console-token'] !== undefined || req.headers['x-shiloh-session'] !== undefined ||
          Object.keys(query).some(name => /^(token|api[_-]?key|authorization|access[_-]?token)$/iu.test(name))) return fail('unauthorized')
      if (req.method !== 'GET' && req.method !== 'POST') return fail('method_not_allowed')
      const execution = options.execution
      const signal = AbortSignal.any([controller.signal, lifetime.signal, options.authority.signal, ...(execution ? [execution.signal] : [])])
      const guard = currentGuard(signal, () => authorityCurrent() && (!execution || execution.isCurrent()))
      guard.ensureCurrent()
      const input = await readBody(req, 2 * 1024 * 1024)
      if (req.method === 'GET' && input.length) return fail('validation_error')
      const body = taskBody(input, req.headers['content-type'] ?? '')
      const credentials = { token: bearer[1]!, cookie: '' }
      if (exposesCredential(JSON.stringify(body), credentials) || exposesCredential(idempotency?.[0] ?? '', credentials)) return fail('validation_error')
      const result = await options.externalTasks(bearer[1]!, {
        method: req.method, pathname: url.pathname, params: {}, query, body, ...key,
      }, guard)
      return json(res, result.value, result.status, credentials, guard, bodySecrets(body))
    }
    if (business && req.headers.authorization !== undefined) return fail('unauthorized')
    if (business && Object.hasOwn(query, 'token')) return fail('validation_error')
    if ((url.pathname === '/api/task-center/watch' || url.pathname.startsWith('/api/workflows') ||
        url.pathname.startsWith('/api/platform/')) && Object.hasOwn(query,'token')) return fail('invalid_request')
    const headerToken = req.headers['x-console-token']
    if (headerToken !== undefined && typeof headerToken !== 'string' || headerToken && query.token && headerToken !== query.token) return fail('invalid_request')
    const credentials = Object.freeze({ token: headerToken || query.token || '', cookie: req.headers.cookie ?? '' })
    if (credentials.token.length > 8192 || credentials.cookie.length > 16_384) return fail('invalid_request')
    delete query.token
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (serveFrontend(req, res, url.pathname, options.frontendDir)) return
    }
    const guard = hostGuard(AbortSignal.any([controller.signal, lifetime.signal, options.authority.signal]))
    guard.ensureCurrent()
    if (url.pathname === '/api/auth/state') {
      if (req.method !== 'GET') return fail('method_not_allowed')
      const state = await options.auth.state(credentials, guard)
      guard.ensureCurrent()
      if (typeof state.hasUser !== 'boolean' || typeof state.tokenWorks !== 'boolean' ||
          state.username !== null && typeof state.username !== 'string' || ![null, 'session', 'token'].includes(state.via)) return fail('request_failed')
      return json(res, { hasUser: state.hasUser, username: state.username, tokenWorks: state.tokenWorks, via: state.via,
        ...state.identity ? {identity:{...state.identity}} : {},
        ...state.setupTicketRequired === true ? {setupTicketRequired:true} : {} }, 200, credentials, guard)
    }
    if (url.pathname.startsWith('/api/auth/')) {
      const action = url.pathname.slice('/api/auth/'.length) as AgentConsoleAuthAction
      if (!authActions.has(action)) return fail('not_found')
      if (req.method !== 'POST') return fail('method_not_allowed')
      const principal = await options.auth.authenticate(credentials, guard)
      guard.ensureCurrent()
      const actor = principal && principalCopy(principal)
      if (req.headers['x-shiloh-session'] && (!actor || req.headers['x-shiloh-session']!==createHash('sha256').update(actor.id).digest('hex'))) return fail('unauthorized')
      if (action === 'password' && actor?.via !== 'session') return fail('unauthorized')
      const body = jsonBody(await readBody(req, 64 * 1024), req.headers['content-type'] ?? '')
      const fields = action==='register'?['username','password','code']:action === 'login' || action === 'setup' ? ['username', 'password'] : action === 'password' ? ['oldPassword', 'newPassword'] : []
      if (Object.keys(body).some(key => !fields.includes(key) || typeof body[key] !== 'string')) return fail('invalid_request')
      const current = () => guard.isCurrent() && (!actor || options.auth.isCurrent(actor))
      const context = { ...guard, ...(actor ? { principal: actor } : {}), isCurrent: current,
        ensureCurrent: () => { if (!current()) fail('conflict') } }
      context.ensureCurrent()
      const result = await options.auth.run(action, Object.freeze(body),
        setupTicket ? Object.freeze({...credentials,setupTicket}) : credentials, context)
      // Logout/password may intentionally revoke this session; only host authority is checked afterward.
      guard.ensureCurrent()
      if (result.cookie !== undefined) {
        if (typeof result.cookie !== 'string' || result.cookie.length > 8192 || /[\r\n\u0000]/u.test(result.cookie) ||
            !/;\s*HttpOnly(?:;|$)/iu.test(result.cookie) || !/;\s*SameSite=(?:Strict|Lax)(?:;|$)/iu.test(result.cookie)) return fail('request_failed')
      }
      const payload: Record<string, AgentConsoleJson> = { ok: true }
      if (result.username !== undefined) payload.username = token(result.username, 256)
      if (result.message !== undefined) payload.message = token(result.message, 2000)
      // Serialize/filter first so a rejected auth result cannot issue a cookie.
      const serialized = JSON.stringify(payload)
      if (exposesCredential(serialized, credentials, result.cookie, [...bodySecrets(body),...setupTicket ? [setupTicket] : []]) ||
          !options.allowsResponse(serialized, 'application/json')) return fail('request_failed')
      guard.ensureCurrent()
      if (result.cookie !== undefined) res.setHeader('set-cookie', result.cookie)
      return send(res, 200, serialized, 'application/json; charset=utf-8')
    }
    const authenticated = await options.auth.authenticate(credentials, guard)
    guard.ensureCurrent()
    if (!authenticated) return fail('unauthorized')
    const principal = principalCopy(authenticated)
    if (req.headers['x-shiloh-session'] && req.headers['x-shiloh-session']!==createHash('sha256').update(principal.id).digest('hex')) return fail('unauthorized')
    const identity=options.auth.identity?.(principal)
    if (identity) {
      res.setHeader('x-shiloh-tenant',encodeURIComponent(identity.tenantId))
      res.setHeader('x-shiloh-user',encodeURIComponent(identity.userId))
    }
    const revoked=options.auth.sessionSignal?.(principal)
    const actorSignal=revoked ? AbortSignal.any([guard.signal,revoked]) : guard.signal
    const baseActorCurrent = () => {
      try { return !res.destroyed && !res.writableEnded && guard.isCurrent() && options.auth.isCurrent(principal) === true } catch { return false }
    }
    // These host-owned read views describe the loaded/stored versions after execution retirement.
    // They retain the real request/session/host guard and never execute Core management commands.
    const stateRequest = req.method === 'GET' && ['/api/config-state', '/api/host/readiness', '/api/workspace', '/api/observe/summary', '/api/pipeline/jobs'].includes(url.pathname) ||
      req.method === 'POST' && url.pathname === '/api/host/restart' && !!options.requestRestart
    const executionCurrent = () => { try { return !options.execution || !options.execution.signal.aborted && options.execution.isCurrent() === true } catch { return false } }
    const actorCurrent = () => baseActorCurrent() && (stateRequest || executionCurrent())
    const responseAuthority: AgentConsoleGuard = currentGuard(guard.signal, baseActorCurrent)
    const actorGuard: AgentConsoleGuard = currentGuard(actorSignal, actorCurrent)
    function boundGuard(binding?: AgentBindingSnapshot): AgentConsoleGuard {
      return currentGuard(actorSignal, () => actorCurrent() && (!binding || bindingCurrent(binding)))
    }
    async function authorize(operation: string, binding?: AgentBindingSnapshot) {
      const permissionGuard = boundGuard(binding)
      permissionGuard.ensureCurrent()
      const result = await options.auth.authorize(principal, operation, binding, permissionGuard)
      permissionGuard.ensureCurrent()
      if (result === 'unavailable') return fail('unavailable')
      if (result !== 'allowed') return fail('forbidden')
    }
    if (url.pathname.startsWith('/api/transfers/')) {
      if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin' ||
        req.headers['x-shiloh-transfer']!=='1') return fail('forbidden')
      if (options.transfers || url.pathname!=='/api/transfers/clipboard') {
        await authorize(url.pathname==='/api/transfers/clipboard'?'transfers.clipboard':'transfers.files')
        return transfer('/api/transfers',actorGuard,principal.id,credentials)
      }
    }
    if (url.pathname === '/api/bindings') {
      if (req.method !== 'GET') return fail('method_not_allowed')
      if (Object.keys(query).length) return fail('invalid_request')
      await authorize('bindings.list')
      const listed = options.bindings.list()
      if (!Array.isArray(listed) || listed.length > 10_000) return fail('unavailable')
      const output: AgentConsoleJson[] = [], seen = new Set<string>()
      for (const entry of listed) {
        const binding = bindingCopy(entry), scopeKey = agentConversationKey(binding), bindingToken = agentBindingToken(binding)
        if (seen.has(scopeKey)) return fail('conflict')
        seen.add(scopeKey)
        const permissionGuard = boundGuard(binding)
        permissionGuard.ensureCurrent()
        const allowed = await options.auth.authorize(principal, 'bindings.read', binding, permissionGuard)
        permissionGuard.ensureCurrent()
        if (allowed === 'unavailable') return fail('unavailable')
        if (allowed !== 'allowed') continue
        const live = options.bindings.resolve(binding.target)
        if (!live || agentBindingToken(live) !== bindingToken || agentConversationKey(live) !== scopeKey) return fail('conflict')
        output.push({ scopeKey, bindingToken, binding: binding as unknown as AgentConsoleJson })
      }
      for (const entry of output) {
        const item = entry as { binding: unknown; scopeKey: string; bindingToken: string }, binding = item.binding as AgentBindingSnapshot
        const live = options.bindings.resolve(binding.target)
        if (!live || agentBindingToken(live) !== item.bindingToken || agentConversationKey(live) !== item.scopeKey) return fail('conflict')
      }
      actorGuard.ensureCurrent()
      return json(res, { bindings: output }, 200, credentials, actorGuard)
    }
    let segments: string[]
    try { segments = url.pathname.split('/').slice(1).map(segment => decodeURIComponent(segment)) } catch { return fail('invalid_request') }
    const matching = routes.filter(route => route.segments.length === segments.length && route.segments.every((segment, index) => segment.param || segment.literal === segments[index]))
    const candidates = matching.filter(route => route.service.method === req.method)
    if (candidates.length > 1) return fail('conflict')
    const selected = candidates[0]
    if (!selected) return fail(matching.length ? 'method_not_allowed' : 'not_found')
    const { service } = selected
    if (service.operation.startsWith('nodes.')) {
      const { origin, 'sec-fetch-site': site } = req.headers
      const secure = options.secureNodeRead && service.operation === 'nodes.list' && req.method === 'GET'
        ? principal.via === 'session' && !credentials.token && !req.headers.authorization &&
          options.secureNodeRead(req) && (origin === undefined ||
            origin === ((req.socket as import('node:tls').TLSSocket).encrypted || req.headers['x-forwarded-proto'] === 'https' ? 'https://' : 'http://') + req.headers.host)
        : options.enrollment?.secure?.(req, true)
      if (!secure || site && site !== 'same-origin' || Object.keys(query).length) return fail('forbidden')
    }
    const params: Record<string, string> = Object.create(null)
    selected.segments.forEach((segment, index) => { if (segment.param) params[segment.param] = token(segments[index], 256) })
    let body: Record<string, AgentConsoleJson> = Object.create(null) as Record<string, AgentConsoleJson>, bytes: Buffer | undefined
    if (business && service.method === 'GET' && (req.headers['transfer-encoding'] ||
        Number(req.headers['content-length'] ?? 0) > 0)) return fail('validation_error')
    if (service.method !== 'GET') {
      const input = await readBody(req, service.maxBodyBytes ?? 2 * 1024 * 1024)
      if (service.body === 'bytes') bytes = input
      else {
        try {
          body = (business ? taskBody : jsonBody)(input, req.headers['content-type'] ?? '')
          if (business && (exposesCredential(JSON.stringify(body), credentials) || exposesCredential(idempotency?.[0] ?? '', credentials))) return fail('validation_error')
        }
        finally { if (service.operation === 'nodes.action' || service.operation === 'platform.accounts.update') input.fill(0) }
      }
    }
    if (service.operation === 'platform.accounts.update' && body.action === 'slot-save') {
      // The general opt-in for insecure device HTTP does not authorize transporting model keys.
      const direct = (req.socket as import('node:tls').TLSSocket).encrypted === true
      const proxied = !!req.headers.host && req.headers.host === options.modelProxyHost?.() &&
        req.headers['x-forwarded-proto'] === 'https' && options.secureNodeRead?.(req)
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
      const loopback = local.includes(req.socket.localAddress ?? '') && local.includes(req.socket.remoteAddress ?? '') &&
        /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu.test(req.headers.host ?? '') &&
        !Object.keys(req.headers).some(key => key === 'via' || key === 'forwarded' || key.startsWith('x-forwarded-'))
      const scheme = direct || proxied ? 'https://' : 'http://'
      if (principal.via !== 'session' || credentials.token || req.headers.authorization || !direct && !proxied && !loopback ||
        req.headers.origin !== undefined && req.headers.origin !== scheme + req.headers.host ||
        req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return fail('forbidden')
    }
    let binding: AgentBindingSnapshot | undefined
    if (service.scope === 'conversation') {
      const scopeKey = query.scopeKey ?? body.scopeKey, expected = query.bindingToken ?? body.bindingToken
      if (query.scopeKey !== undefined && body.scopeKey !== undefined && query.scopeKey !== body.scopeKey ||
          query.bindingToken !== undefined && body.bindingToken !== undefined && query.bindingToken !== body.bindingToken) return fail('invalid_request')
      const scope = decodeAgentConversationKey(token(scopeKey)), expectedToken = token(expected, 8192)
      if (!scope) return fail('invalid_request')
      const live = options.bindings.resolve(scope.target)
      if (!live || agentConversationKey(live) !== scopeKey || agentBindingToken(live) !== expectedToken) return fail('conflict')
      binding = bindingCopy(live)
    } else if ([...selectors].some(key => Object.hasOwn(query, key) || Object.hasOwn(body, key))) return fail(business ? 'validation_error' : 'invalid_request')
    for (const key of selectors) { delete query[key]; delete body[key] }
    await authorize(service.operation, binding)
    const context: AgentConsoleContext = Object.freeze({ principal, ...(binding ? { binding } : {}), ...boundGuard(binding),
      ...(options.auth.identity?.(principal) || service.operation === 'tasks.watch' ? {reauthorize: () => authorize(service.operation,binding)} : {}) })
    context.ensureCurrent()
    if (!service.handle) return send(res, 503, JSON.stringify(publicError(req,'unavailable')), 'application/json; charset=utf-8', false)
    const request: AgentConsoleRequest = Object.freeze({ ...key, method: req.method as AgentConsoleMethod, pathname: url.pathname,
      params: Object.freeze(params), query: Object.freeze(query), body: Object.freeze(body), ...(bytes ? { bytes: Uint8Array.from(bytes), contentType: req.headers['content-type'] ?? '' } : {}) })
    const checkResponse = (serialized: string) => {
      if (Buffer.byteLength(serialized) > maximumBody || exposesCredential(serialized, credentials, undefined, bodySecrets(body)) || !options.allowsResponse(serialized, 'application/json')) fail('request_failed')
    }
    options.commits?.open(context, request, service.operation, responseAuthority, checkResponse)
    const closeCommit = () => options.commits?.close(context)
    context.signal.addEventListener('abort', closeCommit, { once: true })
    try {
      const result: AgentConsoleResponse = await service.handle(request, context)
      if (options.commits?.isCommitted(result)) {
        const verified = options.commits.verify(result, context, true)
        return send(res, verified.status, verified.body, 'application/json; charset=utf-8')
      }
      // A successful self-change revokes the initiating session after the SQL commit.
      // Only an empty acknowledgement may outlive it. Keep the host/request guard.
      if ((service.operation==='platform.users.change' && identity && body.userId===identity.userId ||
          service.operation==='platform.roles.change') &&
          revoked?.aborted && result.kind==='json' && result.value && typeof result.value==='object' &&
          'ok' in result.value && result.value.ok===true) {
        return json(res,{ok:true},200,credentials,guard)
      }
      context.ensureCurrent()
      if (result.kind === 'sse') {
        const status = result.status === undefined ? 200 : result.status
        if (!Number.isInteger(status) || status < 200 || status > 299 ||
            typeof result.stream?.[Symbol.asyncIterator] !== 'function') return fail('request_failed')
        const iterator = result.stream[Symbol.asyncIterator]()
        if (typeof iterator?.next !== 'function') return fail('request_failed')

        const canWrite = () => !res.destroyed && !res.writableEnded && context.isCurrent()
        const abort = () => controller.abort()
        const executionSignal = stateRequest ? undefined : options.execution?.signal
        let finishOnAbort!: () => void
        const aborted = new Promise<void>(resolve => { finishOnAbort = resolve })
        context.signal.addEventListener('abort', finishOnAbort, { once: true })
        res.once('close', abort)
        executionSignal?.addEventListener('abort', abort, { once: true })

        async function writeFrames() {
          // Close the original iterator once in finally, including after normal exhaustion.
          const frames = { [Symbol.asyncIterator]: () => ({ next: () => iterator.next() }) }
          for await (const frame of frames) {
            if (!canWrite()) { abort(); break }
            const { event, data } = frame
            if (event !== undefined && (typeof event !== 'string' || !sseEventName.test(event))) return fail('request_failed')
            const serialized = JSON.stringify(data)
            if (serialized === undefined) return fail('request_failed')
            checkResponse(serialized)
            if (event !== undefined) checkResponse(JSON.stringify(event))
            if (!canWrite()) { abort(); break }
            const name = event === undefined ? '' : `event: ${event}\n`
            if (!res.write(`${name}data: ${serialized}\n\n`)) await once(res, 'drain', { signal: context.signal })
          }
        }

        try {
          req.setTimeout(0)
          res.setTimeout?.(0)
          context.ensureCurrent()
          res.writeHead(status, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
            connection: 'keep-alive', 'x-accel-buffering': 'no', ...securityHeaders })
          res.flushHeaders?.()
          await Promise.race([writeFrames(), aborted])
        } catch (error) {
          if (!res.headersSent) throw error
          if (canWrite()) res.write('event: error\ndata: {"error":"request_failed"}\n\n')
          abort()
        } finally {
          context.signal.removeEventListener('abort', finishOnAbort)
          res.off('close', abort)
          executionSignal?.removeEventListener('abort', abort)
          if (res.headersSent && !res.writableEnded && !res.destroyed) res.end()
          try {
            const cleanup = Promise.resolve(iterator.return?.()).catch(() => {})
            if (!context.signal.aborted) await cleanup
          } catch { /* Iterator cleanup cannot change the response. */ }
        }
        return
      }
      const status = result.status ?? 200
      if (!Number.isInteger(status) || status < 200 || status > 599 || [204, 205, 304].includes(status)) return fail('request_failed')
      if (result.kind === 'json') {
        if (service.operation === 'host.restart' && status === 202 && options.requestRestart) {
          res.once('finish', () => { if (res.statusCode === 202) options.requestRestart!() })
        }
        return json(res, result.value, status, credentials, context, bodySecrets(body))
      }
      if (result.kind !== 'bytes' || !(result.value instanceof Uint8Array) || result.value.byteLength > maximumBody ||
          !/^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9= ._-]+)?$/iu.test(result.contentType) ||
          exposesCredential(result.value, credentials, undefined, bodySecrets(body)) || !options.allowsResponse(result.value, result.contentType)) return fail('request_failed')
      context.ensureCurrent()
      return send(res, status, result.value, result.contentType)
    } finally { context.signal.removeEventListener('abort', closeCommit); closeCommit() }
  }
  const server = http.createServer({ maxHeaderSize: 32 * 1024 }, (req, res) => {
    const controller = new AbortController()
    active.add(controller)
    const disconnect = () => { if (!res.writableEnded) controller.abort() }
    res.once('close', disconnect)
    void handle(req, res, controller).catch(error => {
      if (res.headersSent || res.destroyed) { res.destroy(); return }
      const code = error instanceof AgentConsoleError && Object.hasOwn(statuses, error.code) ? error.code : 'request_failed'
      send(res, statuses[code] ?? 500, JSON.stringify({ ...publicError(req,code), ...(['commit_outcome_unknown', 'configuration_recovery_required'].includes(code) ? { requiresRestart: true } : {}),
        ...(code === 'configuration_recovery_required' ? { recoveryRequired: true } : {}) }), 'application/json; charset=utf-8', code)
    }).finally(() => { controller.abort(); active.delete(controller); res.off('close', disconnect) })
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 5000
  async function close(mode: 'stop' | 'restart' = 'stop'): Promise<void> {
    if (closing) return closing
    options.authority.signal.removeEventListener('abort', stop)
    if (mode === 'stop') {
      lifetime.abort()
      for (const controller of active) controller.abort()
    }
    closing = (async () => {
      try {
        if (!server.listening && listening) await listening.catch(() => {})
        if (!server.listening) return
        await new Promise<void>((resolve, reject) => {
          const deadline = mode === 'restart' ? setTimeout(() => server.closeAllConnections(), 2_000) : undefined
          server.close(error => {
            clearTimeout(deadline)
            if (error) reject(error)
            else resolve()
          })
          if (mode === 'stop') server.closeAllConnections()
        })
      } finally {
        lifetime.abort()
        for (const controller of active) controller.abort()
      }
    })()
    return closing
  }
  const stop = () => { void close().catch(() => {}) }
  options.authority.signal.addEventListener('abort', stop, { once: true })
  async function listen(): Promise<AddressInfo> {
    if (!authorityCurrent()) return fail('unavailable')
    if (server.listening) return server.address() as AddressInfo
    if (listening) return listening
    listening = new Promise<AddressInfo>((resolve, reject) => {
      const error = (failure: Error) => { server.off('listening', ready); reject(failure) }
      const ready = () => { server.off('error', error); if (!authorityCurrent()) { reject(new AgentConsoleError('unavailable')); stop(); return }
        const address = server.address() as AddressInfo
        options.enrollment?.bind(address.address, address.port)
        resolve(address)
      }
      server.once('error', error); server.once('listening', ready); server.listen(port, host)
    })
    return listening
  }
  return { server, listen, close }
}
