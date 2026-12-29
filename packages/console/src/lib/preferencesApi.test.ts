import { flushPromises, mount, RouterLinkStub, type VueWrapper } from '@vue/test-utils'
import { NMessageProvider } from 'naive-ui'
import { h } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import JarvisVoiceBar from '../components/JarvisVoiceBar.vue'
import JarvisChatPage from '../pages/JarvisChatPage.vue'
import { ApiError } from './api'
import type { JarvisEvent } from './jarvisApi'
import {
  fetchJarvisSettings,
  saveJarvisSettings,
  streamJarvisLiveEvents,
  streamJarvisVoiceTurn,
  testJarvisMobilePush,
  type JarvisLiveStreamEvent,
  type JarvisSettingsSnapshot,
  type MobilePushDeliveryReceipt,
  type VoiceSessionEvent
} from './preferencesApi'

const encoder = new TextEncoder()
const voiceInput = { sessionId: 'default', transcript: '贾维斯，查看磁盘' }
const listening = { type: 'state_changed', from: 'idle', to: 'listening', at: 1 } as const
const completed = {
  type: 'turn_complete',
  transcript: '查看磁盘',
  at: 5,
  result: {
    turnId: 'voice-1',
    status: 'completed',
    classification: {
      mode: 'owner_direct',
      intent: 'device_control',
      taskFirst: true,
      requiresParticipationPreCheck: false,
      reason: '设备任务'
    },
    replyText: '磁盘空间充足 🤖',
    rounds: 1,
    toolCallsExecuted: 0,
    pendingApprovals: [],
    suppressedPersonaExtensions: [],
    activePersonaExtensions: []
  }
} satisfies VoiceSessionEvent

const approvalEvent = {
  id: 'event-approval-1',
  category: 'approval_update',
  severity: 'warn',
  source: 'console',
  title: '审批状态更新',
  summary: '需要确认归档',
  occurredAt: 20,
  payload: {},
  trustDomain: 'owner',
  agentId: 'jarvis'
} satisfies JarvisEvent

const settingsSnapshot: JarvisSettingsSnapshot = {
  schema: 1,
  version: 7,
  updatedAt: 100,
  quietHours: { enabled: false, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 },
  voice: {
    enabled: true,
    apiUrl: 'https://voice.example.com/v1',
    apiKeyEnv: 'VOICE_KEY',
    asrModel: 'whisper-1',
    ttsModel: 'tts-1',
    ttsVoice: 'alloy',
    ttsFormat: 'wav',
    wakeWords: ['贾维斯', 'jarvis'],
    requireWakeWord: true,
    bargeInEnabled: true
  },
  personaExtensions: { mood: false, rhythm: true, lifeInterests: true },
  qqOwnerMemorySync: false,
  zones: [
    {
      id: 'home',
      name: '家',
      kind: 'home',
      latitude: 31.2,
      longitude: 121.5,
      radiusMeters: 100,
      exitHysteresisMeters: 30
    }
  ],
  pushChannels: [
    {
      id: 'phone',
      name: '手机',
      channel: 'ntfy',
      targetId: 'owner-phone',
      url: 'https://push.example.com/owner',
      headerName: 'Authorization',
      tokenEnv: 'PUSH_TOKEN',
      enabled: true
    }
  ]
}
const pushReceipt = {
  channel: 'ntfy',
  targetId: 'owner-phone',
  delivered: true
} satisfies MobilePushDeliveryReceipt

function audioChunk(seq: number): VoiceSessionEvent {
  return {
    type: 'tts_audio_chunk',
    at: seq + 2,
    chunk: {
      seq,
      format: 'wav',
      mime: 'audio/wav',
      base64: btoa(String(seq)),
      textSegment: '磁盘空间'
    }
  }
}

function sseText(event: { type: string }) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function sseResponse(body: ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

function openSse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const response = sseResponse(
    new ReadableStream({
      start: (body) => {
        controller = body
      },
      cancel
    })
  )
  return {
    response,
    cancel,
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close()
  }
}

function getButton(wrapper: VueWrapper, label: string) {
  const button = wrapper.findAll('button').find((button) => button.text() === label)
  if (!button) throw new Error(`找不到按钮 ${label}`)
  return button
}

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem('shiloh-console-token')
})

describe('Phase 5 SSE', () => {
  it('decodes incremental voice frames with mixed line endings and UTF-8 splits', async () => {
    const frames: VoiceSessionEvent[] = [
      listening,
      { type: 'wake_detected', wakeWord: '贾维斯', transcript: voiceInput.transcript, at: 2 },
      audioChunk(1),
      completed
    ]
    const wire =
      frames
        .map((frame, index) => {
          const newline = index % 2 ? '\r\n' : '\n'
          const data = JSON.stringify(frame, null, 2)
            .split('\n')
            .map((line) => 'data: ' + line)
          return [': keepalive', 'event: ' + frame.type, ...data, '', ''].join(newline)
        })
        .join('') +
      'event: wake_detected\ndata: {"type":"wrong"}\n\nevent: tts_done\ndata: invalid\n\n'
    const bytes = encoder.encode(wire)
    const response = sseResponse(
      new ReadableStream({
        start(body) {
          for (let index = 0; index < bytes.length; index += 1)
            body.enqueue(bytes.subarray(index, index + 1))
          body.close()
        }
      })
    )
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response)
    const onEvent = vi.fn()
    localStorage.setItem('shiloh-console-token', 'test-token')

    await streamJarvisVoiceTurn(voiceInput, { onEvent }, { fetchImpl })

    expect(onEvent.mock.calls.map(([event]) => event)).toEqual(frames)
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/jarvis/voice/turn',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(voiceInput)
      })
    )
    const headers = new Headers(fetchImpl.mock.calls[0][1]?.headers)
    expect(headers.get('x-console-token')).toBe('test-token')
    expect(headers.get('accept')).toBe('text/event-stream')
    expect(headers.get('content-type')).toBe('application/json')
    expect(response.body?.locked).toBe(false)
  })

  it('cancels the voice reader and stops delivery during a multi-frame chunk', async () => {
    const sse = openSse()
    const controller = new AbortController()
    const onEvent = vi.fn(() => controller.abort())
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sse.response)
    sse.write(sseText(listening) + sseText(completed))

    await streamJarvisVoiceTurn(voiceInput, { onEvent }, { signal: controller.signal, fetchImpl })

    expect(onEvent.mock.calls).toHaveLength(1)
    expect(sse.cancel).toHaveBeenCalledOnce()
    expect(sse.response.body?.locked).toBe(false)
    expect(fetchImpl.mock.calls[0][1]?.signal).toBe(controller.signal)
  })

  it('reads a split snapshot, a live event and a heartbeat, then aborts a pending read', async () => {
    const sse = openSse()
    const controller = new AbortController()
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sse.response)
    const onEvent = vi.fn()
    const snapshot: JarvisLiveStreamEvent = { type: 'snapshot', at: 10, data: { events: [] } }
    const event: JarvisLiveStreamEvent = {
      type: 'jarvis_event',
      at: 20,
      data: { event: approvalEvent }
    }
    const heartbeat: JarvisLiveStreamEvent = { type: 'heartbeat', at: 30, data: {} }
    const stream = streamJarvisLiveEvents({ onEvent }, { signal: controller.signal, fetchImpl })

    sse.write(sseText(snapshot).slice(0, -1))
    await flushPromises()
    expect(onEvent).not.toHaveBeenCalled()
    sse.write('\n' + sseText(event) + sseText(heartbeat))
    await vi.waitFor(() =>
      expect(onEvent.mock.calls.map(([value]) => value)).toEqual([snapshot, event, heartbeat])
    )
    controller.abort()
    await stream

    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/jarvis/events/stream',
      expect.objectContaining({
        method: 'GET',
        signal: controller.signal
      })
    )
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get('accept')).toBe('text/event-stream')
    expect(sse.cancel).toHaveBeenCalledOnce()
    expect(sse.response.body?.locked).toBe(false)
  })
})

describe('Phase 5 JSON requests', () => {
  it('loads and saves versioned settings and returns push receipts with console auth', async () => {
    const { schema, version, updatedAt, ...settings } = settingsSnapshot
    const saved = { ...settingsSnapshot, version: version + 1 }
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ settings: settingsSnapshot }))
      .mockResolvedValueOnce(Response.json({ settings: saved }))
      .mockResolvedValueOnce(Response.json({ ok: true, receipts: [pushReceipt] }))
    localStorage.setItem('shiloh-console-token', 'test-token')
    vi.stubGlobal('fetch', fetchImpl)
    const controller = new AbortController()
    const saveInput = { settings, expectedVersion: version }
    const pushInput = {
      title: '测试',
      body: '测试内容',
      severity: 'warn',
      deepLink: '/workspace/chat'
    } as const

    await expect(fetchJarvisSettings({ signal: controller.signal })).resolves.toEqual(
      settingsSnapshot
    )
    await expect(saveJarvisSettings(saveInput)).resolves.toEqual(saved)
    await expect(testJarvisMobilePush(pushInput)).resolves.toEqual([pushReceipt])

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ['/api/jarvis/settings', 'GET', undefined],
      ['/api/jarvis/settings', 'PUT', JSON.stringify(saveInput)],
      ['/api/jarvis/mobile/push/test', 'POST', JSON.stringify(pushInput)]
    ])
    expect(fetchImpl.mock.calls[0][1]?.signal).toBe(controller.signal)
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      })
      const headers = new Headers(init?.headers)
      expect(headers.get('x-console-token')).toBe('test-token')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('content-type')).toBe(init?.body ? 'application/json' : null)
    }
  })

  it.each([false, true])('reports HTTP errors and dispatches unauthorized only while current (aborted=%s)', async (aborted) => {
    const unauthorized = vi.fn()
    const controller = new AbortController()
    window.addEventListener('console:unauthorized', unauthorized)
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        if (aborted) controller.abort()
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      })
      const failure = fetchJarvisSettings({ fetchImpl, signal: controller.signal })
      await expect(failure).rejects.toBeInstanceOf(ApiError)
      await expect(failure).rejects.toMatchObject({ status: 401, message: 'unauthorized' })
      expect(unauthorized).toHaveBeenCalledTimes(aborted ? 0 : 1)
    } finally {
      window.removeEventListener('console:unauthorized', unauthorized)
    }
  })
})

describe('JarvisVoiceBar', () => {
  it('offers transcript voice turns over HTTP and interrupts an active stream', async () => {
    vi.stubGlobal('isSecureContext', false)
    const sse = openSse()
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sse.response)
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = mount(JarvisVoiceBar, { props: { sessionId: 'web-test' } })
    try {
      expect(wrapper.text()).toContain('浏览器麦克风需要 HTTPS 或 localhost')
      expect(getButton(wrapper, '按住说话').attributes('disabled')).toBeDefined()
      expect(wrapper.find('input[aria-label="语音测试文本"]').exists()).toBe(false)
      await getButton(wrapper, '调试模拟').trigger('click')
      await wrapper.get('input[aria-label="语音测试文本"]').setValue(voiceInput.transcript)
      await getButton(wrapper, '语音播报模拟').trigger('click')
      sse.write(sseText(listening))
      await vi.waitFor(() => expect(wrapper.text()).toContain('聆听中'))

      const [path, init] = fetchImpl.mock.calls[0]
      expect(path).toBe('/api/jarvis/voice/turn')
      expect(JSON.parse(String(init?.body))).toEqual({
        sessionId: 'web-test',
        transcript: voiceInput.transcript
      })
      await getButton(wrapper, '打断').trigger('click')

      expect(init?.signal?.aborted).toBe(true)
      expect(sse.cancel).toHaveBeenCalledOnce()
      expect(wrapper.text()).toContain('已打断')
      expect(wrapper.emitted('turn-finished')).toHaveLength(1)
    } finally {
      wrapper.unmount()
    }
  })

  it('uploads an Opus clip on release and stops the microphone track', async () => {
    const stopTrack = vi.fn()
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] })
    const start = vi.fn()
    class TestRecorder {
      static isTypeSupported(mime: string) {
        return mime === 'audio/ogg;codecs=opus'
      }

      state: RecordingState = 'inactive'
      ondataavailable?: (event: { data: Blob }) => void
      onstop?: () => void
      readonly mimeType = 'audio/ogg;codecs=opus'

      start() {
        this.state = 'recording'
        start()
      }

      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['OggS']) })
        this.onstop?.()
      }
    }
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('navigator', { userAgent: navigator.userAgent, mediaDevices: { getUserMedia } })
    vi.stubGlobal('MediaRecorder', TestRecorder)
    const sse = openSse()
    sse.close()
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sse.response)
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = mount(JarvisVoiceBar, { props: { sessionId: 'default' } })
    try {
      const mic = getButton(wrapper, '按住说话')
      await mic.trigger('keydown', { key: ' ' })
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
      expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
      expect(fetchImpl).not.toHaveBeenCalled()
      await mic.trigger('keyup', { key: ' ' })
      await vi.waitFor(() => expect(wrapper.emitted('turn-finished')).toHaveLength(1))

      const [path, init] = fetchImpl.mock.calls[0]
      expect(path).toBe('/api/jarvis/voice/turn')
      expect(JSON.parse(String(init?.body))).toEqual({
        sessionId: 'default',
        audioFormat: 'opus',
        audioBase64: 'T2dnUw=='
      })
      expect(stopTrack).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
    }
  })

  it('plays TTS in order and clears buffered audio when interrupted after the stream ends', async () => {
    const players: TestAudio[] = []
    class TestAudio {
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      play = vi.fn().mockResolvedValue(undefined)
      pause = vi.fn()
      load = vi.fn()
      removeAttribute = vi.fn()
      constructor(readonly source: string) {
        players.push(this)
      }
    }
    vi.stubGlobal('Audio', TestAudio)
    const sse = openSse()
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(sse.response)
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = mount(JarvisVoiceBar, { props: { sessionId: 'default' } })
    try {
      await getButton(wrapper, '调试模拟').trigger('click')
      await wrapper.get('input').setValue('测试播报')
      await getButton(wrapper, '语音播报模拟').trigger('click')
      sse.write([audioChunk(1), audioChunk(2), audioChunk(3), completed].map(sseText).join(''))
      sse.close()
      await vi.waitFor(() => expect(wrapper.emitted('turn-finished')).toHaveLength(1))

      expect(players.map((audio) => audio.source)).toEqual(['data:audio/wav;base64,MQ=='])
      expect(players[0].play).toHaveBeenCalledOnce()
      players[0].onended?.()
      expect(players.map((audio) => audio.source)).toEqual([
        'data:audio/wav;base64,MQ==',
        'data:audio/wav;base64,Mg=='
      ])
      const interruptedAudioEnded = players[1].onended
      await getButton(wrapper, '打断').trigger('click')
      interruptedAudioEnded?.()
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true)
      expect(players[1].pause).toHaveBeenCalledOnce()
      expect(players).toHaveLength(2)
      expect(wrapper.text()).toContain('已打断')
    } finally {
      wrapper.unmount()
    }
  })
})

describe('JarvisSettingsPanel', () => {
  it('edits quiet hours and toggles, saves with the loaded version and sends a test push', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
      if (path === '/api/jarvis/mobile/push/test') return Response.json({ receipts: [pushReceipt] })
      if (init?.method === 'PUT') {
        return Response.json({
          settings: {
            ...JSON.parse(String(init.body)).settings,
            version: 8,
            schema: 1,
            updatedAt: 200
          }
        })
      }
      return Response.json({ settings: settingsSnapshot })
    })
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = mount(JarvisSettingsPanel)
    try {
      await flushPromises()
      const startHour = wrapper.get<HTMLInputElement>('input[aria-label="起始小时"]')
      expect(startHour.element.value).toBe('23')
      await startHour.setValue('22')
      await wrapper.get('[role="switch"][aria-label="启用安静时段"]').trigger('click')
      await wrapper.get('[role="switch"][aria-label="免打扰"]').trigger('click')
      await wrapper.get('[role="switch"][aria-label="启用打断"]').trigger('click')
      expect(getButton(wrapper, '保存设置').attributes('type')).toBe('submit')
      await wrapper.get('form').trigger('submit')
      await flushPromises()

      const put = fetchImpl.mock.calls.find(([, init]) => init?.method === 'PUT')
      expect(put?.[0]).toBe('/api/jarvis/settings')
      expect(JSON.parse(String(put?.[1]?.body))).toEqual({
        expectedVersion: 7,
        settings: {
          quietHours: { ...settingsSnapshot.quietHours, enabled: true, sleepFrom: 22 },
          doNotDisturb: true,
          personaExtensions: settingsSnapshot.personaExtensions,
          voice: { ...settingsSnapshot.voice, bargeInEnabled: false },
          zones: settingsSnapshot.zones,
          pushChannels: settingsSnapshot.pushChannels,
          qqOwnerMemorySync: false
        }
      })
      expect(wrapper.text()).toContain('已保存')
      await getButton(wrapper, '发送测试推送').trigger('click')
      await flushPromises()
      expect(fetchImpl).toHaveBeenCalledWith(
        '/api/jarvis/mobile/push/test',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            title: 'Shiloh Hub 测试推送',
            body: '这是一条推送渠道测试消息。',
            severity: 'info'
          })
        })
      )
      expect(wrapper.text()).toContain('ntfy · owner-phone · 已送达')
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps edits visible on a conflict and reloads the current version for a retry', async () => {
    const current = {
      ...settingsSnapshot,
      version: 8,
      quietHours: { ...settingsSnapshot.quietHours, sleepFrom: 21 }
    }
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ settings: settingsSnapshot }))
      .mockResolvedValueOnce(Response.json({ error: 'version_conflict' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ settings: current }))
      .mockResolvedValueOnce(Response.json({ settings: { ...current, version: 9 } }))
    vi.stubGlobal('fetch', fetchImpl)
    const wrapper = mount(JarvisSettingsPanel, { props: { section: 'runtime' } })
    try {
      await flushPromises()
      const startHour = wrapper.get<HTMLInputElement>('input[aria-label="起始小时"]')
      await startHour.setValue('22')
      await wrapper.get('form').trigger('submit')
      await flushPromises()

      expect(startHour.element.value).toBe('22')
      expect(wrapper.text()).toContain('设置版本已更新')
      expect(getButton(wrapper, '保存设置').attributes('disabled')).toBeDefined()
      await getButton(wrapper, '重新加载').trigger('click')
      await flushPromises()
      expect(startHour.element.value).toBe('21')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(JSON.parse(String(fetchImpl.mock.calls[3][1]?.body)).expectedVersion).toBe(8)
    } finally {
      wrapper.unmount()
    }
  })
})

it('updates the conversation and the drawer from voice and live events', async () => {
  const live = openSse()
  const voice = openSse()
  const snapshotEvent = {
    ...approvalEvent,
    id: 'event-snapshot',
    category: 'custom',
    title: '历史事件',
    occurredAt: 10
  }
  let approvalReads = 0
  const fetchImpl = vi.fn<typeof fetch>(async (request) => {
    const path = String(request).split('?')[0]
    if (path === '/api/jarvis/events/stream') return live.response
    if (path === '/api/jarvis/voice/turn') return voice.response
    if (path === '/api/jarvis/approvals') approvalReads += 1
    const data: Record<string, object> = {
      '/api/jarvis/sessions/default/messages': { messages: [] },
      '/api/jarvis/sessions': { sessions: [] },
      '/api/jarvis/events': { events: [snapshotEvent] },
      '/api/jarvis/devices': { devices: [] },
      '/api/jarvis/approvals': { approvals: [] },
      '/api/jarvis/settings': { settings: settingsSnapshot }
    }
    return data[path] ? Response.json(data[path]) : new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchImpl)
  const wrapper = mount(NMessageProvider, {
    slots: { default: () => h(JarvisChatPage) },
    global: { stubs: { teleport: true, RouterLink: RouterLinkStub } }
  })
  try {
    await flushPromises()
    live.write(
      sseText({
        type: 'snapshot',
        at: 15,
        data: { events: [snapshotEvent] }
      } as JarvisLiveStreamEvent)
    )
    const update: JarvisLiveStreamEvent = {
      type: 'jarvis_event',
      at: 20,
      data: { event: approvalEvent }
    }
    live.write(sseText(update) + sseText(update))
    await vi.waitFor(() => expect(approvalReads).toBe(2))
    expect(wrapper.find('button[aria-label="事件流，1 条未读事件"]').exists()).toBe(true)

    expect(wrapper.find('.voice-bar').exists()).toBe(false)
    await getButton(wrapper, '语音输入').trigger('click')
    await getButton(wrapper, '调试模拟').trigger('click')
    await wrapper.get('input[aria-label="语音测试文本"]').setValue(voiceInput.transcript)
    await getButton(wrapper, '语音播报模拟').trigger('click')
    const voiceEvents: VoiceSessionEvent[] = [
      { type: 'asr_final', text: voiceInput.transcript, at: 2 },
      { type: 'kernel_event', event: { type: 'text_delta', delta: '磁盘空间' }, at: 3 },
      completed
    ]
    voice.write(voiceEvents.map(sseText).join(''))
    voice.close()
    await vi.waitFor(() =>
      expect(wrapper.findAll('.timeline .message-content').map((item) => item.text())).toEqual([
        completed.transcript,
        completed.result.replyText
      ])
    )

    await getButton(wrapper, '事件流').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('实时态势与审批')
    expect(wrapper.findAll('.n-tabs-tab').map((item) => item.attributes('data-name'))).toEqual([
      'approvals',
      'verification',
      'events'
    ])
    expect(wrapper.findAll('.drawer-card strong').map((item) => item.text())).toEqual([
      approvalEvent.title,
      snapshotEvent.title
    ])
    expect(wrapper.find('button[aria-label*="未读事件"]').exists()).toBe(false)

    expect(
      wrapper
        .findAllComponents(RouterLinkStub)
        .filter((link) => link.element.closest('.drawer-links'))
        .map((link) => link.props('to'))
    ).toEqual(['/devices', '/memory', '/personas', '/system'])
  } finally {
    wrapper.unmount()
  }
  expect(live.cancel).toHaveBeenCalledOnce()
})
