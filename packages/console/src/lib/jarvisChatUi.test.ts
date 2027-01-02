import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { NMessageProvider, NSelect } from 'naive-ui'
import { h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisChatPage from '../pages/JarvisChatPage.vue'
import WorkspacePage from '../domains/workspace/index.vue'
import { authState, type AuthState } from './api'
import { consoleQueries } from './consoleQueries'
import type { JarvisChatMessageDto, JarvisSessionSummary } from './jarvisApi'
import { appendLiveMessages, createSessionView, type TimelineMessage } from './jarvisChatState'
import { clearJarvisChatUser, jarvisChatStorage, jarvisChatUserKey, reconcileJarvisChatUser } from './jarvisChatStorage'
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

it.each(['chat', 'workspace'] as const)('retries a recoverable %s turn using the saved persona and original payload', async (page) => {
  const id = 'ws-recovery'
  const roles = [{ personaId: 'review', name: 'Reviewer' }, { personaId: 'default', name: 'Hespera' }]
  let binding = { sessionId: id, title: 'Recovery fixture', personaId: 'review', revision: 1, focusDeviceId: null }
  const sent: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request, init) => {
    const { pathname } = url(request)
    const item = () => ({ ...summary(id, binding.title), personaId: binding.personaId, bindingRevision: binding.revision })
    if (pathname === '/api/workspace-sessions') {
      if (init?.method === 'POST') binding = { ...binding, personaId: 'default', revision: 2 }
      return Response.json({ roles, sessions: [binding], devices: [], canCreateRoles: true })
    }
    if (pathname === '/api/jarvis/personas') return Response.json({ available: true, personas: roles.map(({ personaId, name }) => ({ id: personaId, name })) })
    if (pathname === '/api/jarvis/workspace') return Response.json({ attachmentProfile: 'standard', turnStatus: true,
      builtInTools: ['tools.search'], approvals: { list: false, decide: false, createInChat: false }, reminders: { list: true, createInChat: false } })
    if (pathname === '/api/account-pool') return Response.json({ managedBy: 'platform', chatReady: true, entries: [] })
    if (pathname === '/api/jarvis/sessions') return Response.json({ sessions: [item()] })
    if (pathname.endsWith('/messages')) return Response.json({ session: item(), personaId: binding.personaId,
      bindingRevision: binding.revision, messages: [], revision: 1 })
    if (pathname.includes('/turns/')) return Response.json({ clientTurnId: sent[0]?.clientTurnId, state: 'failed', retryable: true })
    if (pathname === '/api/jarvis/chat/stream') {
      sent.push(JSON.parse(String(init?.body)))
      return new Response('event: error\ndata: {"type":"error","code":"rate_limited"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    return noRecords(pathname)
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/workspace', component: WorkspacePage }, { path: '/workspace/chat', component: JarvisChatPage },
    ...['/models', '/devices', '/personas', '/memory', '/system'].map(path => ({ path, component: { render: () => null } })),
  ] })
  await router.push({ path: page === 'chat' ? '/workspace/chat' : '/workspace', query: { session: id } })
  const wrapper = mount(NMessageProvider, { slots: { default: () => h(RouterView) }, global: { plugins: [router] } })
  cleanups.push(() => wrapper.unmount())
  const button = (name: RegExp) => wrapper.findAll('button').find(item => name.test(item.text()))
  const form = page === 'chat' ? 'form.composer' : 'article form.domain-stack'
  await vi.waitFor(() => expect(wrapper.find(form + ' textarea').exists()).toBe(true))
  if (page === 'chat') {
    await vi.waitFor(() => expect(wrapper.findAllComponents(NSelect)
      .find(component => component.attributes('class')?.includes('session-persona'))?.props('value')).toBe('review'))
    const picker = wrapper.get('input[type="file"]')
    Object.defineProperty(picker.element, 'files', { value: [new File(['test attachment'], 'source.txt')] })
    await picker.trigger('change')
    await vi.waitFor(() => expect(wrapper.get('.composer-attachments').text()).toMatch(/全文|Full text/u))
  }
  await wrapper.get(form + ' textarea').setValue('Recover the same turn')
  await wrapper.get(form).trigger('submit')
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  const check = /查询发送状态|Check turn status/u
  const retry = /重试上一条消息|Retry the same message/u
  await vi.waitFor(() => expect(button(check)).toBeDefined())
  await button(check)!.trigger('click')
  await vi.waitFor(() => expect(button(retry)).toBeDefined())
  if (page === 'chat') {
    const selector = wrapper.findAllComponents(NSelect).find(component => component.attributes('class')?.includes('session-persona'))
    expect(selector?.props('value')).toBe('review')
    selector!.vm.$emit('update:value', 'default')
    await vi.waitFor(() => expect(selector!.props('value')).toBe('default'))
    expect(sent[0]?.attachments).toEqual([{ kind: 'file', name: 'source.txt', mime: 'text/plain', base64: btoa('test attachment') }])
  } else {
    await wrapper.get('article select').setValue('default')
    await vi.waitFor(() => expect(wrapper.text()).toMatch(/会话人设已更新|Session persona updated/u))
  }
  await button(retry)!.trigger('click')
  await vi.waitFor(() => expect(sent).toHaveLength(2))
  expect(sent[0]).toMatchObject({ personaId: 'review', revision: 1, text: 'Recover the same turn' })
  expect(sent[1]).toEqual({ ...sent[0], personaId: 'default', revision: 2 })
})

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
  consoleQueries.clear(false)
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
        { path: '/workspace', component: WorkspacePage },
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

  it('uses real standard capabilities, sends 6,000 Chinese characters, and retries a confirmed failure with the same payload', async () => {
    const requests: Array<{ clientTurnId: string; attachments: { name: string; base64: string }[] }> = []
    let status = 'failed'
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request, init) => {
      const { pathname } = url(request)
      if (pathname === '/api/jarvis/workspace') return Response.json({ attachmentProfile: 'standard', turnStatus: true,
        builtInTools: ['tools.search'], approvals: { list: false, decide: false, createInChat: false }, reminders: { list: true, createInChat: false } })
      if (pathname.includes('/turns/')) return Response.json({ clientTurnId: requests.at(-1)!.clientTurnId,
        state: status, retryable: status === 'failed', errorCode: status === 'failed' ? 'rate_limited' : 'turn_unknown' })
      if (pathname !== '/api/jarvis/chat/stream') return noRecords(pathname)
      requests.push(JSON.parse(String(init?.body)))
      const code = requests.length === 1 ? 'rate_limited' : 'turn_unknown'
      return new Response(`event: error\ndata: ${JSON.stringify({ type: 'error', code })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } })
    }))
    const wrapper = openPage()
    const button = (name: string) => wrapper.findAll('button').find(item => item.text() === name)
    await vi.waitFor(() => expect(wrapper.text()).toContain('搜索网页'))
    expect(wrapper.get('.prompts').text()).not.toMatch(/NAS|待审批|设置提醒/u)
    const content = '中文'.repeat(3_000)
    const picker = wrapper.get('input[type="file"]')
    Object.defineProperty(picker.element, 'files', { value: [new File([content], '资料.rs')] })
    await picker.trigger('change')
    await vi.waitFor(() => expect(wrapper.get('.composer-attachments').text()).toContain('全文'))
    await wrapper.get('textarea').setValue('请总结附件')
    await wrapper.get('form.composer').trigger('submit')
    await vi.waitFor(() => expect(button('查询发送状态')).toBeDefined())
    const raw = atob(requests[0]!.attachments[0]!.base64)
    expect(new TextDecoder().decode(Uint8Array.from(raw, byte => byte.charCodeAt(0)))).toBe(content)
    await button('查询发送状态')!.trigger('click')
    await vi.waitFor(() => expect(button('重试上一条消息')).toBeDefined())
    status = 'unknown'
    await button('重试上一条消息')!.trigger('click')
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[1]).toEqual(requests[0])
    await vi.waitFor(() => expect(button('查询发送状态')).toBeDefined())
    await button('查询发送状态')!.trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('模型可能已经处理此请求'))
    expect(button('重试上一条消息')).toBeUndefined()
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

it('continues a workspace transcript in chat and sends using the saved persona and revision', async () => {
  authState.value = { hasUser: true, username: 'draft-transfer', tokenWorks: false }
  const id = 'ws-review'
  let current = { sessionId: id, title: 'Review workspace', personaId: 'review', revision: 1, focusDeviceId: null }
  const roles = [{ personaId: 'review', name: 'Reviewer' }, { personaId: 'default', name: 'Hespera' }]
  const workspace = () => ({ roles, sessions: [current], canCreateRoles: true, devices: [] })
  const item = () => ({ ...summary(id, current.title), personaId: current.personaId, bindingRevision: current.revision })
  const chat = liveStream()
  const api = vi.fn<typeof fetch>(async (request, init) => {
    const { pathname, searchParams } = url(request)
    if (pathname === '/api/workspace-sessions') {
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ action: 'bind', sessionId: id, personaId: 'default', revision: 1 })
        current = { ...current, personaId: 'default', revision: 2 }
      }
      return Response.json(workspace())
    }
    if (pathname === '/api/jarvis/personas') return Response.json({ available: true, personas: roles.map(({ personaId, name }) => ({ id: personaId, name })) })
    if (pathname === '/api/jarvis/sessions') return Response.json({ sessions: [item()] })
    if (pathname === '/api/jarvis/sessions/' + id + '/messages') {
      return Response.json({ session: item(), personaId: current.personaId, bindingRevision: current.revision,
        messages: searchParams.has('afterSeq') ? [] : [message(1, 'Stored workspace history')], revision: 1 })
    }
    if (pathname === '/api/jarvis/chat/stream') return chat.response
    if (pathname === '/api/account-pool') return Response.json({ entries: [] })
    return noRecords(pathname)
  })
  vi.stubGlobal('fetch', api)
  const empty = { render: () => null }
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/workspace/chat', component: JarvisChatPage }, { path: '/workspace', component: WorkspacePage },
    ...['/models', '/devices', '/personas', '/memory', '/system'].map(path => ({ path, component: empty })),
  ] })
  await router.push('/workspace')
  const wrapper = mount(NMessageProvider, { slots: { default: () => h(RouterView) }, global: { plugins: [router] } })
  cleanups.push(() => wrapper.unmount())
  await vi.waitFor(() => expect(wrapper.get('.domain-list-item').text()).toContain('Review workspace'))
  await wrapper.get('.domain-list-item').trigger('click')
  await vi.waitFor(() => expect(wrapper.text()).toContain('Stored workspace history'))
  const chatPath = wrapper.get('a[href^="/workspace/chat"]').attributes('href')!
  expect(chatPath).toBe('/workspace/chat?session=' + id)
  expect(wrapper.get('[data-testid="workspace-attachments"]').attributes('href')).toBe(chatPath)
  expect(wrapper.get('[data-testid="workspace-readiness"]').attributes('data-tone')).toBe('warn')
  await wrapper.get('.workspace-composer-input').setValue('Unsent workspace draft')
  await router.push(chatPath)
  await vi.waitFor(() => expect(wrapper.text()).toContain('Stored workspace history'))
  expect(wrapper.get<HTMLTextAreaElement>('textarea').element.value).toBe('Unsent workspace draft')
  expect(JSON.stringify(sessionStorage)).not.toContain('Unsent workspace draft')
  const selector = wrapper.findAllComponents(NSelect).find(component => component.attributes('class')?.includes('session-persona'))
  expect(selector?.props('value')).toBe('review')
  selector?.vm.$emit('update:value', 'default')
  await vi.waitFor(() => expect(selector?.props('value')).toBe('default'))
  expect(wrapper.text()).toContain('Stored workspace history')
  await wrapper.get('textarea').setValue('Continue this thread')
  await wrapper.get('form.composer').trigger('submit')
  await vi.waitFor(() => {
    const call = api.mock.calls.find(([request]) => url(request).pathname === '/api/jarvis/chat/stream')
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ sessionId: id, personaId: 'default', revision: 2 })
  })
  chat.write('error', { code: 'budget_exhausted', message: 'Daily budget exhausted' })
  chat.close()
  await vi.waitFor(() => expect(wrapper.text()).toMatch(/今日模型调用额度|daily model call budget/u))
  const workbenchPath = wrapper.get('a[href^="/workspace?"]').attributes('href')!
  await router.push(workbenchPath)
  await vi.waitFor(() => {
    expect(wrapper.text()).toContain('Stored workspace history')
    expect(wrapper.get<HTMLSelectElement>('.workspace-chat select').element.value).toBe('default')
  })
})

function sessionLogin(userId: string, sessionEpoch = 'initial'): AuthState {
  return {
    hasUser: true, username: userId, tokenWorks: false,
    identity: { tenantId: 'chat-tenant', userId, sessionEpoch, role: 'member', capabilities: [], policyRevision: 1, grantGeneration: 1 }
  }
}

function conversationRouter() {
  const empty = { render: () => null }
  return createRouter({ history: createMemoryHistory(), routes: [
    { path: '/workspace', component: WorkspacePage },
    { path: '/workspace/chat', component: JarvisChatPage },
    ...['/models', '/devices', '/personas', '/memory', '/projects', '/system'].map(path => ({ path, component: empty })),
  ] })
}

it('restores an older selection on both pages and preserves query and history when switching', async () => {
  const login = sessionLogin('route-selection')
  reconcileJarvisChatUser(login)
  authState.value = login
  cleanups.push(() => clearJarvisChatUser(login))
  const storage = jarvisChatStorage(jarvisChatUserKey(login))
  const recent = Array.from({ length: 100 }, (_, index) => ({
    sessionId: 'recent-' + index, title: 'Recent chat ' + index, personaId: 'default', revision: 0, focusDeviceId: null
  }))
  const older = 'older-than-recent'
  storage.saveSelection(older)
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request) => {
    const { pathname } = url(request)
    calls.push(pathname)
    if (pathname === '/api/workspace-sessions') {
      return Response.json({ roles: [{ personaId: 'default', name: 'Hespera' }], sessions: recent, devices: [] })
    }
    if (pathname === '/api/jarvis/sessions') {
      return Response.json({ sessions: recent.map(item => summary(item.sessionId, item.title)), nextCursor: 'older' })
    }
    if (pathname.endsWith('/messages')) {
      const id = pathname.split('/').at(-2)!
      return Response.json({ session: summary(id, id), personaId: 'default', bindingRevision: 0,
        messages: [message(1, 'History of ' + id)], revision: 1 })
    }
    return noRecords(pathname)
  }))
  const router = conversationRouter()
  await router.push({ path: '/workspace', query: { session: ['invalid', 'duplicate'], projectId: 'work-1' } })
  const wrapper = mount(NMessageProvider, { slots: { default: () => h(RouterView) }, global: { plugins: [router] } })
  cleanups.push(() => wrapper.unmount())
  await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ session: older, projectId: 'work-1' }))
  await vi.waitFor(() => expect(wrapper.text()).toContain('History of ' + older))
  expect(calls).toContain('/api/jarvis/sessions/' + older + '/messages')
  expect(storage.selection()).toBe(older)

  await wrapper.get('.domain-list-item').trigger('click')
  await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ session: 'recent-0', projectId: 'work-1' }))
  router.back()
  await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe(older))
  router.forward()
  await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('recent-0'))

  const chatLink = wrapper.get('[data-testid="workspace-attachments"]').attributes('href')!
  expect(router.resolve(chatLink).query).toEqual({ session: 'recent-0', projectId: 'work-1' })
  await router.push({ path: '/workspace/chat', query: { session: older, projectId: 'work-1' } })
  await vi.waitFor(() => expect(wrapper.text()).toContain('History of ' + older))
  expect(storage.selection()).toBe(older)
  const workspaceLink = wrapper.get('a[href^="/workspace?"]').attributes('href')!
  expect(router.resolve(workspaceLink).query).toEqual({ session: older, projectId: 'work-1' })
})

it.each([['chat', 'workspace'], ['workspace', 'chat']] as const)(
  'looks up the original %s turn after a restart into %s without replaying the request', async (source, destination) => {
    const login = sessionLogin('restart-from-' + source)
    reconcileJarvisChatUser(login)
    authState.value = login
    cleanups.push(() => clearJarvisChatUser(login))
    const storage = jarvisChatStorage(jarvisChatUserKey(login))
    const sessionId = 'ws-restarting'
    const binding = { sessionId, personaId: 'default', title: 'Recovering session', revision: 1, focusDeviceId: null }
    const item = { ...summary(sessionId, binding.title), personaId: binding.personaId, bindingRevision: binding.revision }
    const chat = liveStream()
    const sent: Array<{ sessionId: string; clientTurnId: string; text: string; attachments?: unknown[] }> = []
    const statusReads: string[] = []
    let status: 'inflight' | 'complete' = 'inflight'
    let originalSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (request, init) => {
      const { pathname } = url(request)
      if (pathname === '/api/workspace-sessions') return Response.json({
        roles: [{ personaId: 'default', name: 'Hespera' }], sessions: [binding], devices: [], canCreateRoles: true
      })
      if (pathname === '/api/account-pool') return Response.json({ managedBy: 'platform', chatReady: true, entries: [] })
      if (pathname === '/api/jarvis/workspace') return Response.json({ attachmentProfile: 'standard', turnStatus: true })
      if (pathname === '/api/jarvis/sessions') return Response.json({ sessions: [item] })
      if (pathname === '/api/jarvis/sessions/' + sessionId + '/messages') return Response.json({
        session: item, personaId: binding.personaId, bindingRevision: binding.revision,
        messages: status === 'complete' ? [message(1, 'Saved response after restart')] : [], revision: 1
      })
      if (pathname.includes('/turns/')) {
        statusReads.push(pathname)
        return Response.json({ clientTurnId: sent[0]?.clientTurnId, state: status, retryable: false })
      }
      if (pathname === '/api/jarvis/chat/stream') {
        sent.push(JSON.parse(String(init?.body)))
        originalSignal = init?.signal ?? undefined
        return chat.response
      }
      return noRecords(pathname)
    }))
    const sourceRouter = conversationRouter()
    await sourceRouter.push({ path: source === 'chat' ? '/workspace/chat' : '/workspace', query: { session: sessionId } })
    const original = mount(NMessageProvider, {
      slots: { default: () => h(RouterView) }, global: { plugins: [sourceRouter] }
    })
    let mounted = true
    const unmount = () => { if (mounted) { original.unmount(); mounted = false } }
    cleanups.push(unmount)
    const originalForm = source === 'chat' ? 'form.composer' : 'article form.domain-stack'
    await vi.waitFor(() => expect(storage.selection()).toBe(sessionId))
    await vi.waitFor(() => expect(original.find(originalForm + ' textarea').exists()).toBe(true))
    if (source === 'chat') {
      const picker = original.get('input[type="file"]')
      Object.defineProperty(picker.element, 'files', { value: [new File(['private report body'], 'private-report.txt')] })
      await picker.trigger('change')
      await vi.waitFor(() => expect(original.get('.composer-attachments').text()).toMatch(/全文|Full text/u))
    }
    await original.get(originalForm + ' textarea').setValue('Private original message')
    await original.get(originalForm).trigger('submit')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(storage.pendingTurns()).toEqual([{
      sessionId, clientTurnId: sent[0]!.clientTurnId, createdAt: expect.any(Number)
    }])
    const storageValues = Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!))
    expect(storageValues.join(' ')).not.toMatch(/Private original message|private-report\.txt|private report body/u)
    if (source === 'workspace') {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      await sourceRouter.push('/workspace?session=default')
      expect(confirm).toHaveBeenCalledOnce()
      expect(sourceRouter.currentRoute.value.query.session).toBe(sessionId)
    }

    unmount()
    authState.value = sessionLogin(login.username!, 'after-restart')
    expect(originalSignal?.aborted).toBe(true)
    const restartedRouter = conversationRouter()
    await restartedRouter.push(destination === 'chat' ? '/workspace/chat' : '/workspace')
    const restarted = mount(NMessageProvider, {
      slots: { default: () => h(RouterView) }, global: { plugins: [restartedRouter] }
    })
    cleanups.push(() => restarted.unmount())
    const statusPath = '/api/jarvis/sessions/' + sessionId + '/turns/' + sent[0]!.clientTurnId
    await vi.waitFor(() => expect(statusReads).toEqual([statusPath]))
    await vi.waitFor(() => expect(restarted.text()).toMatch(/此请求仍在处理|This turn is still running/u))
    expect(restartedRouter.currentRoute.value.query.session).toBe(sessionId)
    expect(restarted.get<HTMLTextAreaElement>('textarea').element.value).toBe('')
    expect(restarted.text()).not.toMatch(/重试上一条消息|Retry the same message|private-report/u)
    expect(sent).toHaveLength(1)

    status = 'complete'
    await restarted.findAll('button').find(button => /查询发送状态|Check turn status/u.test(button.text()))!.trigger('click')
    await vi.waitFor(() => expect(restarted.text()).toContain('Saved response after restart'))
    expect(storage.pendingTurns()).toEqual([])
    expect(sent).toHaveLength(1)
  }
)
