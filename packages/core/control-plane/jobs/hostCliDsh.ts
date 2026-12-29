type Message = Record<string, unknown>

const idPattern = /^[a-z0-9][a-z0-9._:-]{0,127}$/iu

export class DshAcpTurn {
  private phase: 'initialize' | 'load' | 'new' | 'prompt' | 'complete' = 'initialize'
  private expected = 1
  private buffer = ''
  private size = 0
  private initialized = false
  output: string | undefined
  terminal: 'succeeded' | 'failed' | undefined

  constructor(private readonly cwd: string, public sessionId: string | undefined,
    private text: string, private readonly send: (message: Message) => void) {}

  start() {
    if (this.initialized || this.phase !== 'initialize' || (this.sessionId !== undefined && !idPattern.test(this.sessionId))) {
      throw new Error('Invalid ACP start')
    }
    this.initialized = true
    this.request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'shiloh', version: '1' } })
  }

  resume(text: string) {
    if (this.phase !== 'complete' || this.terminal !== 'succeeded' || !this.sessionId || !text.trim()) {
      throw new Error('ACP session busy or unavailable')
    }
    this.text = text
    this.prompt()
  }

  private prompt() {
    this.phase = 'prompt'
    this.buffer = ''
    this.size = 0
    this.output = undefined
    this.terminal = undefined
    const text = this.text
    this.text = ''
    this.request(++this.expected, 'session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] })
  }

  private request(id: number, method: string, params: Message) {
    this.send({ jsonrpc: '2.0', id, method, params })
  }

  read(message: Message) {
    if (message.jsonrpc !== '2.0' || this.phase === 'complete') throw new Error('Invalid ACP message')
    if (message.method === 'session/update' && message.id === undefined && (this.phase === 'prompt' || this.phase === 'load')) {
      const params = message.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } } } | undefined
      if (params?.sessionId !== this.sessionId) throw new Error('ACP session drift')
      // Loading a session replays history. Never include it in the current result.
      if (this.phase === 'load' || params?.update?.sessionUpdate !== 'agent_message_chunk') return
      const part = params.update.content
      if (part?.type !== 'text' || typeof part.text !== 'string') throw new Error('Invalid ACP content')
      this.size += Buffer.byteLength(part.text)
      if (this.size > 64 * 1024) throw new Error('ACP message limit')
      // Deltas can straddle credentials. The receiver reviews the whole turn.
      this.buffer += part.text
      return
    }
    if (message.method === 'session/request_permission' && (typeof message.id === 'number' || typeof message.id === 'string')) {
      this.send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    if (message.method !== undefined || message.error !== undefined || !message.result || typeof message.result !== 'object') {
      throw new Error('ACP request failed')
    }
    const result = message.result as Message
    if (message.id !== this.expected || Array.isArray(result)) throw new Error('ACP outcome unverified')
    if (this.phase === 'initialize' && result.protocolVersion === 1) {
      if (this.sessionId && (result.agentCapabilities as Message | undefined)?.loadSession !== true) throw new Error('ACP resume unverified')
      this.phase = this.sessionId ? 'load' : 'new'
      this.request(++this.expected, 'session/' + this.phase, {
        ...(this.sessionId ? { sessionId: this.sessionId } : {}), cwd: this.cwd, mcpServers: [],
      })
    } else if (this.phase === 'load' || this.phase === 'new') {
      if (this.phase === 'new') {
        if (typeof result.sessionId !== 'string' || !idPattern.test(result.sessionId)) throw new Error('Invalid ACP session')
        this.sessionId = result.sessionId
      } else if (result.sessionId !== undefined && result.sessionId !== this.sessionId) throw new Error('ACP session drift')
      this.prompt()
    } else if (this.phase === 'prompt' && result.stopReason === 'end_turn') {
      this.phase = 'complete'
      this.terminal = 'succeeded'
      this.output = this.buffer
      this.buffer = ''
    } else throw new Error('ACP outcome unverified')
  }
}
