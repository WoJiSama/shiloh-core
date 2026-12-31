import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { NMessageProvider } from 'naive-ui'
import { h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisChatPage from '../pages/JarvisChatPage.vue'
import { authState } from './api'
import type { JarvisChatMessageDto, JarvisSessionSummary } from './jarvisApi'
import { appendLiveMessages, createSessionView, type TimelineMessage } from './jarvisChatState'
import * as markdown from './jarvisMarkdown'

function liveStream() {
  let stream: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder()
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller }
  }), { headers: { 'content-type': 'text/event-stream' } })
  return {
    response,
    write(event: string, body: object) {
      stream.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`))
    },
    close() { stream.close() }
  }
}

function message(seq: number, text: string, extra: Partial<JarvisChatMessageDto> = {}) {
  return {
    id: `message-${seq}`,
    seq,
    role: 'assistant',
    senderId: 'shiloh',
    senderName: '希洛',
    text,
    createdAt: seq,
    ...extra
  } satisfies JarvisChatMessageDto
}

function summary(sessionId: string, title: string): JarvisSessionSummary {
  return { sessionId, title, scopeKey: '', activeSummary: '', preview: '', lastSeq: 0, updatedAt: 1, createdAt: 1 }
}

function url(request: Parameters<typeof fetch>[0]) {
  return new URL(String(request), 'http://localhost')
}

function noRecords(path: string) {
  if (path === '/api/jarvis/approvals') return Response.json({ approvals: [] })
  if (path === '/api/jarvis/sessions') return Response.json({ sessions: [], nextCursor: null })
  if (path === '/api/jarvis/events') return Response.json({ events: [] })
  if (path.endsWith('/messages')) return Response.json({ messages: [], nextBeforeSeq: null, revision: 0 })
  return new Response(null, { status: 404 })
}

function openPage() {
  const wrapper = mount(NMessageProvider, {
    slots: { default: () => h(JarvisChatPage) },
    global: { stubs: { teleport: true, RouterLink: RouterLinkStub } }
  })
  cleanups.push(() => wrapper.unmount())
  return wrapper
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  authState.value = null
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Web chat streaming performance', () => {
  it('retains the latest 100 live timeline entries in order', () => {
    const view = createSessionView()
    const entries = Array.from({ length: 104 }, (_, index): TimelineMessage => ({
      id: String(index),
      role: index % 2 ? 'assistant' : 'user',
      name: '',
      createdAt: index,
      blocks: []
    }))
    for (let index = 0; index < entries.length; index += 2) {
      appendLiveMessages(view, entries[index]!, entries[index + 1]!)
    }
    expect(view.live).toEqual(entries.slice(-100))
  })

  it('renders burst deltas once per frame and drains before approval, error, completion and EOF', async () => {
    const chat = liveStream()
    const parse = vi.spyOn(markdown, 'parseMarkdownBlocks')
    let frameId = 0
    const requestFrame = vi.fn((_callback: FrameRequestCallback) => ++frameId)
    const cancelFrame = vi.fn()
    vi.stubGlobal('requestAnimationFrame', requestFrame)
    vi.stubGlobal('cancelAnimationFrame', cancelFrame)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      return pathname === '/api/jarvis/chat/stream' ? chat.response : noRecords(pathname)
    }))
    const wrapper = openPage()
    await flushPromises()
    await wrapper.get('textarea').setValue('检查状态')
    await wrapper.get('form.composer').trigger('submit')
    await flushPromises()
    requestFrame.mockClear()
    parse.mockClear()

    chat.write('text_delta', { delta: '**已' })
    await flushPromises()
    chat.write('reasoning_delta', { delta: '正在' })
    chat.write('text_delta', { delta: '检查**' })
    chat.write('reasoning_delta', { delta: '核对' })
    await flushPromises()
    expect(requestFrame).toHaveBeenCalledTimes(1)
    expect(parse).not.toHaveBeenCalled()
    expect(wrapper.find('.reasoning').exists()).toBe(false)
    requestFrame.mock.calls[0]![0](0)
    await flushPromises()
    expect(parse.mock.calls).toEqual([['**已检查**']])
    expect(wrapper.get('.message-content strong').text()).toBe('已检查')
    expect(wrapper.get('.reasoning p').text()).toBe('正在核对')

    chat.write('text_delta', { delta: '，等待批准' })
    await flushPromises()
    const approvalFrameId = frameId
    chat.write('approval_required', { commitmentId: 'approval', callId: 'tool', toolName: '确认操作' })
    await flushPromises()
    expect(cancelFrame).toHaveBeenCalledWith(approvalFrameId)
    expect(wrapper.text()).toContain('，等待批准')
    expect(wrapper.text()).toContain('确认操作')

    chat.write('reasoning_delta', { delta: '，已停止' })
    await flushPromises()
    const errorFrameId = frameId
    chat.write('error', { code: 'stream_error', message: '执行遇到错误' })
    await flushPromises()
    expect(cancelFrame).toHaveBeenCalledWith(errorFrameId)
    expect(wrapper.get('.reasoning p').text()).toBe('正在核对，已停止')
    expect(wrapper.text()).toContain('执行遇到错误')

    chat.write('text_delta', { delta: '。' })
    await flushPromises()
    const completeFrameId = frameId
    parse.mockClear()
    chat.write('turn_complete', {
      result: { status: 'failed', replyText: '**已检查**，等待批准。', pendingApprovals: [] }
    })
    await flushPromises()
    expect(cancelFrame).toHaveBeenCalledWith(completeFrameId)
    expect(parse.mock.calls).toEqual([['**已检查**，等待批准。']])

    chat.write('reasoning_delta', { delta: '。' })
    await flushPromises()
    const closeFrameId = frameId
    chat.close()
    await flushPromises()
    expect(cancelFrame).toHaveBeenCalledWith(closeFrameId)
    expect(wrapper.get('.reasoning p').text()).toBe('正在核对，已停止。')
  })

  it('backs off HTTP reconciliation while SSE is healthy and aborts hidden polling', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const historyPath = '/api/jarvis/sessions/default/messages'
    const eventsPath = '/api/jarvis/events'
    const approvalsPath = '/api/jarvis/approvals'
    const timeline = liveStream()
    const events = liveStream()
    let holdHistory = false
    let historySignal: AbortSignal | undefined
    let eventSignal: AbortSignal | undefined
    const fetcher = vi.fn<typeof fetch>(async (request, options) => {
      const { pathname } = url(request)
      if (pathname === historyPath + '/stream') return timeline.response
      if (pathname === eventsPath + '/stream') {
        eventSignal = options?.signal ?? undefined
        return events.response
      }
      if (pathname === historyPath && holdHistory) {
        const signal = options?.signal
        historySignal = signal ?? undefined
        await new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        )
      }
      return noRecords(pathname)
    })
    const countRequests = (path: string) =>
      fetcher.mock.calls.filter(([request]) => url(request).pathname === path).length
    vi.stubGlobal('fetch', fetcher)
    openPage()
    await flushPromises()
    timeline.write('messages_changed', { lastSeq: 0, revision: 0 })
    events.write('snapshot', { events: [] })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(countRequests(historyPath)).toBe(1)
    expect(countRequests(eventsPath)).toBe(1)
    expect(countRequests(approvalsPath)).toBe(1)

    holdHistory = true
    timeline.close()
    await flushPromises()
    expect(countRequests(historyPath)).toBe(2)
    expect(historySignal?.aborted).toBe(false)
    visibility.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(historySignal?.aborted).toBe(true)
    expect(eventSignal?.aborted).toBe(true)
    const requestCount = fetcher.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetcher.mock.calls).toHaveLength(requestCount)
  })
})

describe('Web chat continuity', () => {
  it('shows where a created reminder will appear even when its output was redacted', async () => {
    const chat = liveStream()
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      return pathname === '/api/jarvis/chat/stream' ? chat.response : noRecords(pathname)
    }))
    const wrapper = openPage()
    await flushPromises()
    await wrapper.get('textarea').setValue('提醒我交会议纪要')
    await wrapper.get('form.composer').trigger('submit')
    await flushPromises()

    const tool = 'jarvis_reminder_create'
    const redactedOutput = '{"sessionId":"default"},"deliveryNote":"已脱敏的回执"}'
    chat.write('tool_call_result', { callId: 'created', name: tool, status: 'succeeded', content: redactedOutput })
    chat.write('tool_call_result', { callId: 'unknown', name: tool, status: 'unknown', content: '执行结果待核实' })
    chat.close()

    await vi.waitFor(() => expect(wrapper.findAll('.execution-card')).toHaveLength(2))
    const [created, unknown] = wrapper.findAll('.execution-card')
    const destination = '到期后会记录到 Web 默认会话。外部渠道以届时实际送达回执为准。'
    expect(created.text()).toContain(destination)
    expect(created.get('details pre').text()).toBe(redactedOutput)
    expect(unknown.text()).not.toContain(destination)
  })

  it('reconciles local turns with stored rows and updates reminder delivery at the same sequence', async () => {
    const historyPath = '/api/jarvis/sessions/default/messages'
    const chat = liveStream()
    const timeline = liveStream()
    const reminder = message(2, '交会议纪要', {
      notification: {
        kind: 'reminder',
        status: 'recorded',
        deliveredChannels: [],
        failedChannels: [],
        settled: false
      }
    })
    let records: JarvisChatMessageDto[] = []
    let clientTurnId: string
    const fetchImpl = vi.fn<typeof fetch>(async (request, init) => {
      const { pathname, searchParams } = url(request)
      if (pathname === historyPath + '/stream') return timeline.response
      if (pathname === '/api/jarvis/chat/stream') {
        clientTurnId = JSON.parse(String(init?.body)).clientTurnId
        return chat.response
      }
      if (pathname === historyPath) {
        return Response.json({
          messages: records.filter((entry) => entry.seq > Number(searchParams.get('afterSeq'))),
          revision: records.length,
          nextAfterSeq: null
        })
      }
      return noRecords(pathname)
    })
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = openPage()
    await flushPromises()
    await wrapper.get('textarea').setValue('请查看事项')
    await wrapper.get('form.composer').trigger('submit')
    await flushPromises()
    chat.write('reasoning_delta', { delta: '正在核对' })
    const user = message(1, '请查看事项', { role: 'user', clientTurnId: clientTurnId! })
    records = [user, reminder, message(3, '来自另一台设备')]
    timeline.write('messages_changed', { lastSeq: 3, revision: 3 })
    await vi.waitFor(() => expect(wrapper.text()).toContain('来自另一台设备'))
    expect(wrapper.text()).toContain('外部渠道送达状态待核实')
    expect(wrapper.findAll('.timeline-message').filter((entry) => entry.text().includes('请查看事项'))).toHaveLength(1)
    const updated = {
      ...reminder,
      notification: {
        ...reminder.notification!,
        settled: true,
        failedChannels: ['qq_owner']
      }
    }
    timeline.write('messages_changed', { lastSeq: 3, revision: 4, changedMessages: [updated] })
    timeline.write('messages_changed', { lastSeq: 3, revision: 4, changedMessages: [updated] })
    await vi.waitFor(() => expect(wrapper.text()).toContain('发送失败 QQ 主人私聊'))
    expect(wrapper.text()).toContain('正在核对')
    expect(wrapper.findAll('.timeline-message').filter((entry) => entry.text().includes('交会议纪要'))).toHaveLength(1)
    timeline.close()
    records.push(message(4, '断线期间的审批后续'))
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(wrapper.text()).toContain('断线期间的审批后续'))
    chat.close()
  })

  it('opens a separate verification queue with the operation outcome and guidance', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      if (pathname !== '/api/jarvis/approvals') return noRecords(pathname)
      return Response.json({ approvals: [{
        id: 'unknown',
        title: '保存设备文件',
        status: 'unknown',
        riskTier: 'L2_CONFIRM_REQUIRED',
        updatedAt: 100,
        payloadJson: '{"deviceId":"laptop"}',
        resultJson: '{"status":"unknown","content":"设备响应超时"}',
        allowedActions: []
      }] })
    }))
    const wrapper = openPage()
    await flushPromises()
    await wrapper.get('button[aria-label="待核实，1 项"]').trigger('click')
    await flushPromises()
    const card = wrapper.get('.drawer-list .approval-card')
    expect(card.text()).toContain('最近回执')
    expect(card.text()).toContain('设备响应超时')
    expect(card.text()).toContain('目标设备（laptop）')
    expect(card.findAll('button')).toHaveLength(0)
  })

  it('lets the user find an older session and load the first message from a long history', async () => {
    let older = summary('web-earliest', '最早的读书会')
    const historyPath = '/api/jarvis/sessions/web-earliest/messages'
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request, init) => {
      const { pathname, searchParams } = url(request)
      if (pathname === '/api/jarvis/sessions') {
        if (searchParams.has('q') || searchParams.has('cursor')) {
          return Response.json({ sessions: [older], nextCursor: null })
        }
        return Response.json({
          sessions: Array.from({ length: 50 }, (_, index) => summary(`web-${index}`, `会话 ${index}`)),
          nextCursor: 'older'
        })
      }
      if (pathname === historyPath) {
        return searchParams.has('beforeSeq')
          ? Response.json({ messages: [message(1, '第一条记录')], nextBeforeSeq: null })
          : Response.json({ session: older, messages: [message(26, '最近记录')], nextBeforeSeq: 26 })
      }
      if (pathname === '/api/jarvis/sessions/web-earliest' && init?.method === 'PUT') {
        older = { ...older, title: JSON.parse(String(init.body)).title }
        return Response.json({ session: older })
      }
      return noRecords(pathname)
    }))
    const wrapper = openPage()
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '加载更多会话')!.trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain(older.title))
    await wrapper.get('input[aria-label="搜索会话"]').setValue('读书会')
    await vi.waitFor(() => expect(wrapper.findAll('.session-list [data-session-id]')).toHaveLength(1))
    await wrapper.get('[data-session-id="web-earliest"]').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('最近记录'))
    await wrapper.get('.older-messages').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('第一条记录'))
    await wrapper.get('button[aria-label="重命名会话"]').trigger('click')
    await wrapper.get('input[aria-label="会话标题"]').setValue('读书会安排')
    await wrapper.get('.rename-session').trigger('submit')
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('读书会安排'))
  })

  it('restores the selected session and draft, scopes stopping to the visible session and drops state on logout', async () => {
    authState.value = { hasUser: true, username: 'chat-test', tokenWorks: false }
    const chat = liveStream()
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request, init) => {
      const { pathname } = url(request)
      if (pathname === '/api/jarvis/chat/stream') {
        signal = init?.signal ?? undefined
        return chat.response
      }
      return noRecords(pathname)
    }))
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/workspace/chat', component: JarvisChatPage },
        { path: '/devices', component: { template: '<p>设备</p>' } },
        { path: '/personas', component: { template: '<p>人设</p>' } },
        { path: '/memory', component: { template: '<p>记忆</p>' } },
        { path: '/system', component: { template: '<p>系统</p>' } }
      ]
    })
    await router.push('/workspace/chat')
    const wrapper = mount(NMessageProvider, {
      slots: { default: () => h(RouterView) },
      global: { plugins: [router] }
    })
    cleanups.push(() => wrapper.unmount())
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('default'))
    await wrapper.get('textarea').setValue('A 的问题')
    await wrapper.get('form.composer').trigger('submit')
    await vi.waitFor(() => expect(wrapper.text()).toContain('停止生成'))
    await wrapper.findAll('button').find((button) => button.text() === '新会话')!.trigger('click')
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toMatch(/^web-/))
    const second = router.currentRoute.value.query.session
    router.back()
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('default'))
    expect(wrapper.text()).toContain('停止生成')
    router.forward()
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe(second))
    await wrapper.get('textarea').setValue('B 的草稿')
    expect(wrapper.text()).not.toContain('停止生成')
    expect(signal?.aborted).toBe(false)
    await router.push('/devices')
    await router.push('/workspace/chat')
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe(second))
    expect(wrapper.get('textarea').element.value).toBe('B 的草稿')
    expect(signal?.aborted).toBe(false)
    authState.value = null
    expect(signal?.aborted).toBe(true)
    await router.push('/devices')
    authState.value = { hasUser: true, username: 'another-chat-user', tokenWorks: false }
    await router.push('/workspace/chat')
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('default'))
    expect(wrapper.get('textarea').element.value).toBe('')
  })

  it('previews each attachment, blocks oversized requests, and keeps the draft after a definite rejection', async () => {
    const chatPath = '/api/jarvis/chat/stream'
    const fetchImpl = vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      if (pathname !== chatPath) return noRecords(pathname)
      return Response.json({ error: 'payload_too_large' }, { status: 413 })
    })
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = openPage()
    await flushPromises()
    const composer = wrapper.get('textarea')
    await composer.setValue('草稿内容')
    const picker = wrapper.get('input[type="file"]')
    async function attach(files: File[]) {
      Object.defineProperty(picker.element, 'files', { configurable: true, value: files })
      await picker.trigger('change')
    }
    await attach([
      new File(['PDF content'], 'sample.pdf', { type: 'application/pdf' }),
      new File(['前'.repeat(16_384), '末尾标记'], 'long.txt', { type: 'text/plain' }),
      ...Array.from({ length: 7 }, (_, index) => new File(['正文'], `note-${index}.txt`))
    ])
    await vi.waitFor(() => expect(wrapper.text()).toContain('正文节选（最多 16,384 个字符）'))
    const attachments = wrapper.get('.composer-attachments')
    expect(attachments.text()).toContain('仅文件信息（未读取正文）')
    expect(attachments.text()).toContain('超出 8 份上限')
    await wrapper.get('form.composer').trigger('submit')
    expect(fetchImpl.mock.calls.some(([request]) => url(request).pathname === chatPath)).toBe(false)
    for (let remaining = 8; remaining > 0; remaining -= 1) {
      await attachments.findAll('button')[1]!.trigger('click')
    }
    expect(attachments.findAll('li')).toHaveLength(1)
    await attach([new File(['x'.repeat(1_572_864)], 'edge.txt')])
    await vi.waitFor(() => expect(wrapper.text()).toContain('完整请求超过 2 MiB'))
    await wrapper.get('button[aria-label="移除 edge.txt"]').trigger('click')
    await wrapper.get('form.composer').trigger('submit')
    await vi.waitFor(() => expect(wrapper.text()).toContain('服务端拒收'))
    expect(composer.element.value).toBe('草稿内容')
    expect(attachments.text()).toContain('sample.pdf')
  })

  it('shows saved attachment access when opening history again', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      if (pathname !== '/api/jarvis/sessions/default/messages') return noRecords(pathname)
      return Response.json({
        messages: [message(1, '查看资料', {
          role: 'user',
          attachments: [
            { kind: 'file', name: 'agenda.pdf', status: 'metadata_only' },
            { kind: 'image', name: 'photo.png', status: 'unreadable' }
          ]
        })],
        revision: 1
      })
    }))
    const wrapper = openPage()
    await vi.waitFor(() => expect(wrapper.text()).toContain('agenda.pdf · 仅文件信息'))
    expect(wrapper.text()).toContain('photo.png · 无法读取内容')
  })

  it('translates event severities and hides zero count badges in the toolbar', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      if (pathname === '/api/jarvis/events') {
        return Response.json({
          events: [
            { id: 'e1', category: 'system', severity: 'warn', title: '磁盘提醒', summary: '空间紧张', source: 'nas', occurredAt: 1000 },
            { id: 'e2', category: 'system', severity: 'critical', title: '服务异常', summary: '需要检查', source: 'host', occurredAt: 2000 }
          ]
        })
      }
      return noRecords(pathname)
    }))
    const wrapper = openPage()
    await flushPromises()
    expect(wrapper.findAll('.toolbar-actions .n-badge-sup')).toHaveLength(0)
    await wrapper.get('button[aria-label="事件流"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('提醒')
    expect(wrapper.text()).toContain('重要')
  })

  it('uses exponential backoff for SSE reconnect and stops on HTTP 401', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    let streamCalls = 0
    let return401 = false
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
      const { pathname } = url(request)
      if (pathname === '/api/jarvis/sessions/default/messages/stream') {
        streamCalls += 1
        if (return401) return new Response(null, { status: 401 })
        return new Response(null, { status: 500 })
      }
      if (pathname === '/api/jarvis/events/stream') return liveStream().response
      return noRecords(pathname)
    }))
    openPage()
    await flushPromises()
    expect(streamCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(1999)
    expect(streamCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(streamCalls).toBe(2)

    await vi.advanceTimersByTimeAsync(3999)
    expect(streamCalls).toBe(2)
    return401 = true
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(streamCalls).toBe(3)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(streamCalls).toBe(3)
  })
})
