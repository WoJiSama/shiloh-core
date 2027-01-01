import { enableAutoUnmount, flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import HubEnrollmentPanel from '../components/HubEnrollmentPanel.vue'
import type { EnrollmentInvite, EnrollmentSnapshot } from './enrollmentApi'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setup() {
  const createdAt = Date.now()
  const snapshot: EnrollmentSnapshot = {
    self: { deviceId: 'hub-self', name: '测试 Hub', kind: 'HubSelfNode', environment: 'container' },
    devices: [
      {
        deviceId: 'desktop-a',
        name: '工作桌面',
        platform: 'windows',
        kind: 'Desktop',
        status: 'pending',
        verificationCode: '019234',
        expiresAt: createdAt + 180_000,
        createdAt,
        online: false
      }
    ]
  }
  const invite: EnrollmentInvite = {
    deepLink: 'shiloh://invite/example-secret',
    bootstrap: {
      version: 2,
      hub: 'https://hub.example.test',
      invitationId: 'invite-id',
      secret: 'example-secret',
      expiresAt: createdAt + 180_000
    },
    command: 'shiloh enroll --bootstrap example-secret'
  }
  const requests = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/enrollment') return Response.json(snapshot)
    const body = JSON.parse(String(init?.body))
    if (path === '/api/enrollment/invite') {
      return Response.json({
        ...invite,
        command: body.preauthorizeLinux ? invite.command : undefined
      })
    }
    if (path === '/api/enrollment/decision') {
      const device = snapshot.devices.find((item) => item.deviceId === body.deviceId)
      if (!device) throw new Error('Unknown device')
      device.status =
        body.decision === 'approve' ? 'approved' : body.decision === 'revoke' ? 'revoked' : 'denied'
      delete device.verificationCode
      return Response.json({ status: device.status })
    }
    throw new Error('Unexpected path')
  })
  vi.stubGlobal('fetch', requests)
  const wrapper = mount(HubEnrollmentPanel, { attachTo: document.body, global: { stubs: { RouterLink: RouterLinkStub } } })
  const click = (label: string) => {
    const button = wrapper.findAll('button').find((item) => item.text() === label)
    if (!button) throw new Error(`Missing button ${label}`)
    return button.trigger('click')
  }
  const posts = () =>
    requests.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([path, init]) => ({
        path,
        body: JSON.parse(String(init?.body)),
        credentials: init?.credentials,
        cache: init?.cache,
        redirect: init?.redirect
      }))
  return { wrapper, click, invite, posts, snapshot, requests }
}

describe('Hub enrollment panel', () => {
  it('requires the matching six digits before approval and confirms revocation', async () => {
    const { wrapper, click, posts } = setup()
    await flushPromises()
    expect(wrapper.text()).toContain('容器内的 Hub 进程')
    expect(wrapper.findAll('article')).toHaveLength(1)
    const form = wrapper.get('form')
    await form.get('input').setValue('019235')
    await form.trigger('submit')
    expect(wrapper.text()).toContain('两端的六位验证码必须完全一致')
    expect(posts()).toEqual([])
    await form.get('input').setValue('019234')
    await form.trigger('submit')
    await flushPromises()
    expect(posts()).toEqual([
      {
        path: '/api/enrollment/decision',
        body: { deviceId: 'desktop-a', decision: 'approve', verificationCode: '019234' },
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error'
      }
    ])
    expect(wrapper.text()).toContain('已授权')
    expect(wrapper.text()).not.toContain('019234')
    await click('撤销权限')
    expect(posts()).toHaveLength(1)
    await click('确认撤销')
    await flushPromises()
    expect(posts().at(-1)?.body).toEqual({ deviceId: 'desktop-a', decision: 'revoke' })
    expect(wrapper.text()).toContain('已撤销')
  })

  it('keeps Linux preauthorization explicit and removes invitation material on hide', async () => {
    const { wrapper, click, invite, posts } = setup()
    await flushPromises()
    const originalLocal = { ...localStorage }
    const originalSession = { ...sessionStorage }
    await wrapper.get('select').setValue('Desktop')
    expect(wrapper.text()).not.toContain('Linux 无人值守预授权')
    await click('生成一次性邀请')
    await flushPromises()
    expect(posts().map(({ body }) => body)).toEqual([{ kind: 'Desktop', preauthorizeLinux: false }])
    expect(wrapper.get<HTMLInputElement>('input[readonly]').element.value).toBe(invite.deepLink)
    expect(wrapper.text()).toContain('下载引导 JSON')
    expect(wrapper.find('pre').exists()).toBe(false)
    await click('隐藏邀请')
    expect(wrapper.find('input[readonly]').exists()).toBe(false)
    await wrapper.get('select').setValue('HostAgent')
    await click('Linux 无人值守预授权')
    expect(wrapper.text()).toContain('device.status')
    expect(posts()).toHaveLength(1)
    await click('确认生成 Linux 预授权')
    await flushPromises()
    expect(posts().at(-1)?.body).toEqual({ kind: 'HostAgent', preauthorizeLinux: true })
    expect(wrapper.get('pre').text()).toBe(invite.command)
    await click('隐藏邀请')
    expect(wrapper.html()).not.toContain(invite.bootstrap.secret)
    expect({ ...localStorage }).toEqual(originalLocal)
    expect({ ...sessionStorage }).toEqual(originalSession)
  })

  it('downloads the supplied bootstrap and clears invitations at expiration', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']
    })
    try {
      const { wrapper, click, invite } = setup()
      await flushPromises()
      const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:enrollment')
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement
      ) {
        expect(this.download).toBe('shiloh-enrollment.json')
        expect(this.href).toBe('blob:enrollment')
      })
      await click('生成一次性邀请')
      await flushPromises()
      await click('下载引导 JSON')
      expect(download).toHaveBeenCalledOnce()
      const file = createUrl.mock.calls[0][0] as Blob
      expect(file.type).toBe('application/json')
      expect(JSON.parse(await file.text())).toEqual(invite.bootstrap)
      await vi.advanceTimersByTimeAsync(1000)
      expect(revokeUrl).toHaveBeenCalledWith('blob:enrollment')

      vi.setSystemTime(invite.bootstrap.expiresAt)
      await vi.advanceTimersByTimeAsync(1000)
      expect(wrapper.find('input[readonly]').exists()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('expires pending registration locally and rejects eligible requests only after confirmation', async () => {
    const { wrapper, click, posts, snapshot } = setup()
    await flushPromises()
    snapshot.devices.unshift({
      ...snapshot.devices[0],
      deviceId: 'expired-a',
      name: '旧桌面',
      expiresAt: Date.now() - 1000
    })
    await click('刷新登记')
    await flushPromises()
    expect(wrapper.findAll('form')).toHaveLength(1)
    expect(
      wrapper
        .findAll('article')
        .find((device) => device.text().includes('旧桌面'))
        ?.text()
    ).toContain('已过期')
    await click('拒绝登记')
    expect(posts()).toHaveLength(0)
    await click('确认拒绝')
    await flushPromises()
    expect(posts().at(-1)?.body).toEqual({ deviceId: 'desktop-a', decision: 'deny' })
    expect(wrapper.text()).toContain('已拒绝')
  })
})
