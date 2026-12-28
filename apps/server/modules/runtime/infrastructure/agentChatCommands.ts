import { createHash } from 'node:crypto'
import type { AgentBindingSnapshot, ConversationAddress, PlatformAccountRef } from '../../../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { CommitmentRedisLike } from '../../../../../packages/core/contracts/commitments.js'
import type { IncomingMessage } from '../../../../../packages/plugin-sdk/contracts/platformMessage.js'
import { agentBindingToken, conversationAddressKey } from '../../../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import type { AgentChatCommand } from '../../../../../plugins/channel-qq/modules/runtime/domain/agentChatCommand.js'

interface MutationGuard {
  isCurrent(): boolean
  ensureCurrent(): Promise<void>
}
export interface AgentChatCommandContext extends MutationGuard {
  readonly message: IncomingMessage
  readonly binding: AgentBindingSnapshot
  readonly signal: AbortSignal
  isOperator(): boolean
  isManager(): Promise<boolean>
  protect(check: () => Promise<boolean>): void
}
interface GroupSettings {
  dice?: boolean
  diceReplies?: boolean
  disabledRules?: string[]
  historyReaders?: string[]
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const blockKey = 'agent:chat-commands:v1:qq-blocked'
const stateKey = (binding: AgentBindingSnapshot) => 'agent:chat-commands:v1:settings:' +
  digest([binding.connectionId, conversationAddressKey(binding.target)])
const ids = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length > 500 || value.some(id => typeof id !== 'string' || !/^[1-9]\d{4,11}$/u.test(id))) {
    throw new Error('QQ 账号名单无效')
  }
  return [...new Set(value)] as string[]
}

const swap = 'if (redis.call("GET", KEYS[1]) or "") ~= ARGV[1] then return 0 end redis.call("SET", KEYS[1], ARGV[2]) return 1'

export function createAgentChatCommands(ports: {
  store: CommitmentRedisLike
  baseBlocked: readonly string[]
  accountBlocked?: ReadonlyMap<string, readonly string[]>
  defaults?: (binding: AgentBindingSnapshot) => Pick<GroupSettings, 'dice' | 'diceReplies'> | undefined
  operators: readonly string[]
  now?: () => number
  ready(binding: AgentBindingSnapshot): boolean
  read(target: ConversationAddress, id: string, guard: { signal: AbortSignal; isCurrent(): boolean }): Promise<IncomingMessage | undefined>
  isManager(binding: AgentBindingSnapshot, user: string, guard: AgentChatCommandContext): Promise<boolean>
  send(text: string, context: AgentChatCommandContext): Promise<void>
  execute(command: AgentChatCommand, context: AgentChatCommandContext): Promise<string | undefined>
  report(error: unknown, binding: AgentBindingSnapshot, id: string): void
}) {
  let blocked: ReadonlySet<string> = new Set(ports.baseBlocked)
  const accountChanges = new Map<string, ReturnType<typeof readBlacklist>>()
  const states = new Map<string, GroupSettings>()
  const tasks = new Set<Promise<void>>()
  const tails = new Map<string, Promise<void>>()
  const stop = new AbortController(), now = ports.now ?? Date.now

  function readBlacklist(value: string | null) {
    if (!value) return { add: [] as string[], remove: [] as string[] }
    const data = JSON.parse(value)
    return { add: ids(data.add), remove: ids(data.remove) }
  }
  function setBlacklist(data: ReturnType<typeof readBlacklist>) {
    const selected = new Set(data.remove)
    blocked = new Set([...ports.baseBlocked, ...data.add].filter(id => !selected.has(id)))
  }
  function decodeSettings(raw: string | null): GroupSettings {
    if (!raw) return {}
    const obj = JSON.parse(raw) as GroupSettings
    const disabled = obj.disabledRules
    if (!obj || obj.dice !== undefined && typeof obj.dice !== 'boolean' ||
        obj.diceReplies !== undefined && typeof obj.diceReplies !== 'boolean' ||
        disabled !== undefined && (!Array.isArray(disabled) || disabled.length > 128 ||
          disabled.some(id => typeof id !== 'string' || !/^[\w.-]{1,96}$/u.test(id)))) throw new Error('群命令配置不可读取')
    return { ...obj, ...(obj.historyReaders === undefined ? {} : { historyReaders: ids(obj.historyReaders) }) }
  }
  async function load(bindings: readonly AgentBindingSnapshot[]) {
    setBlacklist(readBlacklist(await ports.store.get(blockKey)))
    const accounts = new Set([...ports.accountBlocked?.keys() ?? [], ...bindings.filter(row =>
      row.target.account.platform === 'qq' && row.target.account.namespace === 'global').map(row => row.target.account.id)])
    for (const account of accounts) accountChanges.set(account, readBlacklist(await ports.store.get(blockKey + ':' + account)))
    for (const entry of bindings.filter(row => row.target.kind === 'group' && row.target.account.platform === 'qq')) {
      const value = decodeSettings(await ports.store.get(stateKey(entry)))
      states.set(stateKey(entry), value)
    }
  }
  async function editState(binding: AgentBindingSnapshot, guard: MutationGuard, mutate: (current: GroupSettings) => GroupSettings) {
    const key = stateKey(binding)
    for (let i = 0; i < 4; i++) {
      const raw = await ports.store.get(key), candidate = mutate(decodeSettings(raw))
      const updated = JSON.stringify(candidate)
      decodeSettings(updated)
      await guard.ensureCurrent()
      if (!guard.isCurrent()) return false
      if (await ports.store.eval(swap, { keys: [key], arguments: [raw ?? '', updated] }) === 1) {
        states.set(key, decodeSettings(await ports.store.get(key)))
        return true
      }
    }
    return false
  }
  async function editBlacklist(account: PlatformAccountRef, id: string, add: boolean, guard: MutationGuard) {
    if (account.platform !== 'qq' || account.namespace !== 'global' || !/^[1-9]\d{4,11}$/u.test(account.id)) return false
    const key = blockKey + ':' + account.id
    for (let i = 0; i < 4; i++) {
      const raw = await ports.store.get(key), state = readBlacklist(raw)
      const next = { add: state.add.filter(value => value !== id), remove: state.remove.filter(value => value !== id) }
      const list = add ? next.add : next.remove
      list.push(id)
      if (list.length > 500) return false
      await guard.ensureCurrent()
      if (!guard.isCurrent()) return false
      if (await ports.store.eval(swap, { keys: [key], arguments: [raw ?? '', JSON.stringify(next)] }) === 1) {
        accountChanges.set(account.id, readBlacklist(await ports.store.get(key)))
        return true
      }
    }
    return false
  }
  function membership(account: PlatformAccountRef) {
    const changes = accountChanges.get(account.id), removed = new Set(changes?.remove)
    return [...new Set([...blocked, ...ports.accountBlocked?.get(account.id) ?? [], ...changes?.add ?? []])]
      .filter(id => !removed.has(id)).sort()
  }
  function isBlocked(user: IncomingMessage['sender'], account: PlatformAccountRef) {
    if (user.platform !== 'qq' || user.namespace !== 'global' || account.platform !== 'qq' || account.namespace !== 'global') return false
    const changes = accountChanges.get(account.id)
    return !changes?.remove.includes(user.id) && (blocked.has(user.id) || changes?.add.includes(user.id) === true ||
      ports.accountBlocked?.get(account.id)?.includes(user.id) === true)
  }
  async function executeMessage(command: AgentChatCommand, incoming: IncomingMessage, binding: AgentBindingSnapshot) {
    const id = incoming.messageId
    const acceptsImages = command.id === 'emoji' && command.name === '表情包导入'
    if (!id || Math.abs(now() - incoming.occurredAt) > 120_000 || !ports.ready(binding) ||
        !incoming.parts.every(part => part.kind === 'text' || part.kind === 'mention' && part.user !== 'everyone' ||
          acceptsImages && part.kind === 'image')) return
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(95_000)])
    const checks: (() => Promise<boolean>)[] = []
    const isOperator = () => incoming.sender.platform === 'qq' && incoming.sender.namespace === 'global' && ports.operators.includes(incoming.sender.id)
    const isCurrent = () => !signal.aborted && ports.ready(binding) && !isBlocked(incoming.sender, binding.target.account)
    const read = () => ports.read(binding.target, id, { signal, isCurrent })
    const same = (source: IncomingMessage | undefined) => !!source && source.sender.id === incoming.sender.id &&
      source.occurredAt === incoming.occurredAt && source.text === incoming.text && source.quote?.messageId === incoming.quote?.messageId &&
      source.parts.map(part => part.kind).join(',') === incoming.parts.map(part => part.kind).join(',') &&
      JSON.stringify(source.mentions) === JSON.stringify(incoming.mentions)
    const source = await read()
    if (!same(source) || !source) return
    const context: AgentChatCommandContext = {
      signal, message: source, binding, isCurrent, isOperator,
      async isManager() { return isOperator() || ports.isManager(binding, source.sender.id, context) },
      protect(check) { checks.push(check) },
      async ensureCurrent() {
        if (!isCurrent()) throw new Error('命令来源已不可用')
        if (!same(await read()) || !isCurrent()) throw new Error('命令来源已改变')
        for (const check of checks) if (!await check() || !isCurrent()) throw new Error('命令所用来源已改变')
      },
    }
    await context.ensureCurrent()
    const receipt = 'agent:chat-commands:v1:receipt:' + digest([agentBindingToken(binding), id])
    if (await ports.store.set(receipt, '1', { NX: true, EX: 7 * 86400 }) !== 'OK') return
    const result = await ports.execute(command, context)
    if (result && isCurrent()) await ports.send(result, context)
  }
  return {
    load, editState, editBlacklist, membership, isBlocked,
    state(binding: AgentBindingSnapshot): Readonly<GroupSettings> { return { ...ports.defaults?.(binding), ...states.get(stateKey(binding)) } },
    handle(command: AgentChatCommand, incoming: IncomingMessage, binding: AgentBindingSnapshot) {
      if (tasks.size >= 64 || stop.signal.aborted) {
        ports.report(new Error('命令处理队列已满'), binding, incoming.messageId ?? '')
        return Promise.resolve()
      }
      const scope = [agentBindingToken(binding), conversationAddressKey(binding.target)].join(':')
      const previous = tails.get(scope) ?? Promise.resolve()
      const work = previous.then(() => executeMessage(command, incoming, binding))
        .catch(error => ports.report(error, binding, incoming.messageId ?? ''))
      tails.set(scope, work)
      tasks.add(work)
      void work.finally(() => {
        tasks.delete(work)
        if (tails.get(scope) === work) tails.delete(scope)
      }).catch(() => {})
      return work
    },
    async close() { stop.abort(); await Promise.allSettled(tasks) },
  }
}
