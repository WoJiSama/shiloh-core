import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { NMessageProvider } from 'naive-ui'
import { h } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisChatPage from '../pages/JarvisChatPage.vue'
import { streamJarvisChat, type JarvisSseFrame, type KernelTurnClassification } from './jarvisApi'
import { parseInlineTokens, parseMarkdownBlocks } from './jarvisMarkdown'

describe('Jarvis Markdown', () => {
  it('parses closed fences, preserving code, and resumes at the next block', () => {
    const input = ['````ts', 'const ticks = "```"', '````', '', '完成'].join('\r\n')
    expect(parseMarkdownBlocks(input)).toEqual([
      { type: 'code', language: 'ts', code: 'const ticks = "```"' },
      { type: 'paragraph', tokens: [{ type: 'text', text: '完成' }] }
    ])
  })

  it('renders the contents of an unclosed fence while streaming', () => {
    expect(parseMarkdownBlocks('开头\n\n```sh\nprintf "hello"\n')).toEqual([
      { type: 'paragraph', tokens: [{ type: 'text', text: '开头' }] },
      { type: 'code', language: 'sh', code: 'printf "hello"\n' }
    ])
    expect(parseMarkdownBlocks('```')).toEqual([{ type: 'code', language: '', code: '' }])
  })

  it('parses headings and separates ordered and unordered lists', () => {
    expect(parseMarkdownBlocks('# 一级\n## **二级**\n### 三级\n- 一\n+ 二\n1. 三\n2. 四')).toEqual([
      { type: 'heading', level: 1, tokens: [{ type: 'text', text: '一级' }] },
      { type: 'heading', level: 2, tokens: [{ type: 'strong', text: '二级' }] },
      { type: 'heading', level: 3, tokens: [{ type: 'text', text: '三级' }] },
      {
        type: 'list',
        ordered: false,
        items: [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二' }]]
      },
      {
        type: 'list',
        ordered: true,
        items: [[{ type: 'text', text: '三' }], [{ type: 'text', text: '四' }]]
      }
    ])
  })

  it('parses code, bold, italic and HTTP(S) links', () => {
    expect(
      parseInlineTokens('用 `df` 检查 **磁盘**，*请看* [说明](https://example.com/space_(df))')
    ).toEqual([
      { type: 'text', text: '用 ' },
      { type: 'code', text: 'df' },
      { type: 'text', text: ' 检查 ' },
      { type: 'strong', text: '磁盘' },
      { type: 'text', text: '，' },
      { type: 'em', text: '请看' },
      { type: 'text', text: ' ' },
      { type: 'link', label: '说明', href: 'https://example.com/space_(df)' }
    ])
    expect(parseInlineTokens('[说明](http://example.com)')).toEqual([
      { type: 'link', label: '说明', href: 'http://example.com' }
    ])
  })

  it('keeps unsafe links and HTML in text tokens', () => {
    const input = [
      '[点我](javascript:alert(1))',
      '[编码](java&#x73;cript:alert(1))',
      '[内联](data:text/html,alert)',
      '[文件](file:///hello)',
      '[相对](//example.com)',
      '[缺少斜杠](https:example.com)',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>'
    ].join('\n')
    expect(parseMarkdownBlocks(input)).toEqual([
      { type: 'paragraph', tokens: [{ type: 'text', text: input }] }
    ])
    expect(parseInlineTokens('[<img src=x onerror=alert(1)>](https://example.com)')).toEqual([
      { type: 'link', label: '<img src=x onerror=alert(1)>', href: 'https://example.com' }
    ])
  })
})

const classification: KernelTurnClassification = {
  mode: 'owner_direct',
  intent: 'device_control',
  taskFirst: true,
  requiresParticipationPreCheck: false,
  reason: '设备任务'
}
const input = { sessionId: 'default', text: '查看磁盘' }
const encoder = new TextEncoder()

function sseResponse(body: ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

describe('streamJarvisChat', () => {
  afterEach(() => localStorage.removeItem('shiloh-console-token'))

  it('decodes named frames one byte at a time, sends auth, and joins data lines', async () => {
    const summary = {
      commitmentId: 'approval-1',
      callId: 'call-2',
      toolName: 'storage.archive',
      argumentsJson: '{"file":"旧文件"}',
      summary: '批准归档'
    }
    const frames: JarvisSseFrame[] = [
      { type: 'turn_classified', classification },
      { type: 'reasoning_delta', delta: '检查磁盘 🤖' },
      { type: 'text_delta', delta: '当前空间充足' },
      { type: 'tool_call_start', callId: 'call-1', name: 'storage.info', riskTier: 'L0_READ' },
      {
        type: 'tool_call_result',
        callId: 'call-1',
        name: 'storage.info',
        status: 'succeeded',
        content: '完成'
      },
      {
        type: 'approval_required',
        commitmentId: summary.commitmentId,
        callId: summary.callId,
        toolName: summary.toolName,
        summary: summary.summary,
        riskTier: 'L2_CONFIRM_REQUIRED'
      },
      {
        type: 'turn_complete',
        result: {
          turnId: 'turn-1',
          status: 'awaiting_approval',
          classification,
          replyText: '当前空间充足',
          rounds: 2,
          toolCallsExecuted: 1,
          pendingApprovals: [summary],
          suppressedPersonaExtensions: [],
          activePersonaExtensions: []
        }
      }
    ]
    const wire = frames
      .map(({ type, ...payload }, index) => {
        const newline = index % 2 ? '\r\n' : '\n'
        const data = JSON.stringify(payload, null, 2)
          .split('\n')
          .map((line) => 'data: ' + line)
        return [': heartbeat', 'event: ' + type, ...data, '', ''].join(newline)
      })
      .join('')
    const bytes = encoder.encode(wire)
    const response = sseResponse(
      new ReadableStream({
        start(controller) {
          for (let index = 0; index < bytes.length; index += 1) {
            controller.enqueue(bytes.subarray(index, index + 1))
          }
          controller.close()
        }
      })
    )
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response)
    const received: JarvisSseFrame[] = []
    localStorage.setItem('shiloh-console-token', 'test-token')

    await streamJarvisChat(input, { onEvent: (frame) => received.push(frame) }, { fetchImpl })

    const [url, options] = fetchImpl.mock.calls[0]
    expect(url).toBe('/api/jarvis/chat/stream')
    expect(options).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      body: JSON.stringify(input)
    })
    const headers = new Headers(options?.headers)
    expect(headers.get('x-console-token')).toBe('test-token')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('text/event-stream')
    expect(received).toEqual(frames)
    expect(response.body?.locked).toBe(false)
  })

  it('dispatches a data-only frame and ignores malformed or incomplete frames', async () => {
    const response = sseResponse(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              [
                'event: text_delta\rdata: invalid JSON\r\r',
                'data: {"type":"text_delta","delta":"收到"}\r\r',
                'event: text_delta\rdata: {"delta":"partial"}'
              ].join('')
            )
          )
          controller.close()
        }
      })
    )
    const onEvent = vi.fn()
    await streamJarvisChat(
      input,
      { onEvent },
      { fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response) }
    )
    expect(onEvent.mock.calls).toEqual([[{ type: 'text_delta', delta: '收到' }]])
  })

  it('surfaces errors emitted by the console transport', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: error\ndata: {"error":"request_failed"}\n\n'))
        controller.close()
      }
    })
    const onEvent = vi.fn()
    await streamJarvisChat(
      input,
      { onEvent },
      {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(sseResponse(body))
      }
    )
    expect(onEvent.mock.calls).toEqual([
      [
        {
          type: 'error',
          code: 'request_failed',
          message: '对话请求失败'
        }
      ]
    ])
  })

  it('cancels a pending read and releases the reader without dispatching after abort', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    const response = sseResponse(
      new ReadableStream({
        start(body) {
          body.enqueue(encoder.encode('event: text_delta\ndata: {"delta":"第一段"}\n\n'))
        },
        cancel
      })
    )
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response)
    const onEvent = vi.fn()
    const stream = streamJarvisChat(input, { onEvent }, { signal: controller.signal, fetchImpl })

    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce())
    controller.abort()
    await stream

    expect(fetchImpl.mock.calls[0][1]?.signal).toBe(controller.signal)
    expect(cancel).toHaveBeenCalledOnce()
    expect(onEvent.mock.calls).toEqual([[{ type: 'text_delta', delta: '第一段' }]])
    expect(response.body?.locked).toBe(false)
  })

  it('skips the request if the signal was already aborted', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const onEvent = vi.fn()
    await streamJarvisChat(input, { onEvent }, { signal: AbortSignal.abort(), fetchImpl })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('reports a late unauthorized response after the chat stream is aborted', async () => {
    const unauthorized = vi.fn()
    const controller = new AbortController()
    const onEvent = vi.fn()
    window.addEventListener('console:unauthorized', unauthorized)
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        controller.abort()
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      })
      await streamJarvisChat(input, { onEvent }, { signal: controller.signal, fetchImpl })
      expect(unauthorized).toHaveBeenCalledOnce()
      expect(onEvent).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('console:unauthorized', unauthorized)
    }
  })
})

it('renders streamed Markdown as safe DOM and keeps the inline approval receipt visible', async () => {
  const replyText =
    '<script>alert(1)</script> [不安全](javascript:alert(1)) [帮助](https://example.com)'
  const { argumentsJson, ...approval } = {
    commitmentId: 'confirm-archive',
    callId: 'archive-call',
    toolName: 'storage.archive',
    summary: '需要确认归档',
    argumentsJson: '{"file":"旧文件"}'
  }
  const frames: JarvisSseFrame[] = [
    { type: 'turn_classified', classification },
    { type: 'reasoning_delta', delta: '检查归档条件' },
    { type: 'text_delta', delta: replyText },
    { type: 'approval_required', ...approval, riskTier: 'L2_CONFIRM_REQUIRED' },
    {
      type: 'turn_complete',
      result: {
        turnId: 'turn-archive',
        status: 'awaiting_approval',
        classification,
        replyText,
        rounds: 2,
        toolCallsExecuted: 0,
        pendingApprovals: [{ ...approval, argumentsJson }],
        suppressedPersonaExtensions: [],
        activePersonaExtensions: []
      }
    }
  ]
  const receipt = { ok: true, id: approval.commitmentId, status: 'executed', output: '文件已归档' }
  const approvePath = '/api/jarvis/approvals/confirm-archive/approve'
  const fetchImpl = vi.fn<typeof fetch>(async (request) => {
    const path = String(request).split('?')[0]
    if (path === '/api/jarvis/chat/stream') {
      return sseResponse(
        new ReadableStream({
          start(controller) {
            for (const frame of frames) {
              controller.enqueue(
                encoder.encode('event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n')
              )
            }
            controller.close()
          }
        })
      )
    }
    if (path === approvePath) return Response.json(receipt)
    const lists: Record<string, object> = {
      '/api/jarvis/sessions/default/messages': { messages: [] },
      '/api/jarvis/sessions': { sessions: [] },
      '/api/jarvis/approvals': { approvals: [] },
      '/api/jarvis/devices': { devices: [] },
      '/api/jarvis/events': { events: [] }
    }
    return lists[path] ? Response.json(lists[path]) : new Response(null, { status: 404 })
  })

  vi.stubGlobal('fetch', fetchImpl)
  const wrapper = mount(NMessageProvider, {
    attachTo: document.body,
    slots: { default: () => h(JarvisChatPage) },
    global: { stubs: { RouterLink: RouterLinkStub } }
  })
  try {
    await flushPromises()
    const composer = wrapper.get('textarea')
    await composer.setValue('归档旧文件')
    await composer.trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(fetchImpl.mock.calls.some(([path]) => path === '/api/jarvis/chat/stream')).toBe(false)
    await composer.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(wrapper.text()).toContain('Task-First')
    expect(wrapper.text()).toContain('Owner Direct')
    expect(wrapper.get('details.reasoning').text()).toContain('检查归档条件')
    expect(wrapper.text()).toContain('<script>alert(1)</script>')
    expect(wrapper.find('.message-content script').exists()).toBe(false)
    expect(wrapper.findAll('.message-content a').map((link) => link.attributes('href'))).toEqual([
      'https://example.com'
    ])
    const card = wrapper.get('.approval-card')
    expect(card.text()).toContain('旧文件')
    await card
      .findAll('button')
      .find((button) => button.text() === '批准执行')!
      .trigger('click')
    await flushPromises()
    const confirmApprove = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '确认批准'
    )
    confirmApprove?.click()
    await flushPromises()

    expect(fetchImpl).toHaveBeenCalledWith(approvePath, expect.objectContaining({ method: 'POST' }))
    expect(card.text()).toContain('已执行')
    expect(card.text()).toContain('文件已归档')
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})
