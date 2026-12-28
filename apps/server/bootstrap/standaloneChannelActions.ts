import type { AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import { createExampleChannel } from '../../../plugins/channel-example/index.js'
import { createChannelApprovalActions } from './channelApprovalActions.js'

type Options = Parameters<typeof createChannelApprovalActions>[0] & {
  readonly env: Readonly<Record<string,string|undefined>>
}

export function createStandaloneChannelActions(options: Options) {
  const runtime = createChannelApprovalActions(options)
  const id = 'channel-example'
  const config = options.env.SHILOH_CHANNEL_EXAMPLE
  let revoke: (() => void) | undefined
  let start: (() => void) | undefined
  if (config) {
    const row: unknown = JSON.parse(config)
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid example channel configuration')
    const {endpoint,signingKey,accountId,conversationId,senderId} = row as Record<string,unknown>
    if (Object.keys(row).length !== 5 || typeof endpoint !== 'string' || typeof signingKey !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/u.test(signingKey) || typeof accountId !== 'string' ||
        typeof conversationId !== 'string' || typeof senderId !== 'string') throw new Error('Invalid example channel configuration')
    const url = new URL(endpoint)
    if (url.username || url.password || url.hash || url.search ||
        !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname))) {
      throw new Error('Invalid example channel endpoint')
    }
    const key = Buffer.from(signingKey,'base64url')
    if (key.toString('base64url') !== signingKey) throw new Error('Invalid example channel signing key')
    const adapter = createExampleChannel(async (address,message,signal) => {
      try {
        const response = await fetch(url,{method:'POST',redirect:'error',signal,headers:{
          authorization:'Bearer '+signingKey,'content-type':'application/json',
        },body:JSON.stringify({address,message})})
        if (!response.ok || !response.body) return {status:'failed'}
        const reader = response.body.getReader()
        const bytes = new Uint8Array(1024)
        let size = 0
        try {
          for (let next = await reader.read(); !next.done; next = await reader.read()) {
            if (size + next.value.byteLength > bytes.length) return {status:'failed'}
            bytes.set(next.value,size)
            size += next.value.byteLength
          }
        } finally { await reader.cancel().catch(()=>{}) }
        const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)))
        return data && typeof data.messageId === 'string' ? {status:'sent',messageId:data.messageId} : {status:'failed'}
      } catch { return {status:'failed'} }
    })
    key.fill(0)
    start = () => {
      if (revoke) return
      const signingBytes = Buffer.from(signingKey,'base64url')
      try {
        revoke = runtime.register(id,{adapter,signingKey:signingBytes,owner:{address:{kind:'direct',accountId,conversationId},senderId},
          isCurrent:()=>revoke !== undefined})
      } finally { signingBytes.fill(0) }
    }
  }
  const services: AgentConsoleService[] = AGENT_CONSOLE_SERVICES
    .filter(service=>service.operation==='channels.approval.send')
    .map(service=>({...service,async handle({body},context) {
      context.ensureCurrent()
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AgentConsoleError('invalid_request')
      const {source,taskId,approvalId} = body as Readonly<Record<string,unknown>>
      if (Object.keys(body).length !== 3 || source !== id || typeof taskId !== 'string' || typeof approvalId !== 'string') {
        throw new AgentConsoleError('invalid_request')
      }
      const result = await runtime.sendApproval(id,{taskId,approvalId}, {
        title:'Task approval',body:'Review the task in Shiloh before responding.',approveLabel:'Approve',rejectLabel:'Reject',
      },context.signal)
      context.ensureCurrent()
      return {kind:'json',value:result}
    }}))
  return {...runtime,services,hooks:start ? {id:'channel-example' as const,start,stop() {
    revoke?.()
    revoke = undefined
  }} : undefined}
}
