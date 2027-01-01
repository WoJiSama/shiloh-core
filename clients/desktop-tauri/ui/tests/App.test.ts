// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke, listen } from '../src/bridge'
import App from '../src/App.vue'

vi.mock('../src/bridge', () => ({ hasNative: true, invoke: vi.fn(), listen: vi.fn() }))

const events = new Map<string, (data: unknown) => void>()
const stop = vi.fn()
beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  events.clear()
  vi.mocked(invoke).mockResolvedValue({ phase: 'unenrolled', connected: false })
  vi.mocked(listen).mockImplementation(async (name, callback) => {
    events.set(name, callback as (data: unknown) => void)
    return stop
  })
})

describe('desktop UI', () => {
  it('shows the first-confirm code from native state, including leading zeros', async () => {
    const view = mount(App)
    await flushPromises()
    expect(view.text()).toContain('shiloh://')
    events.get('desktop-state')?.({ phase: 'pending', connected: false, verificationCode: '023456' })
    await view.vm.$nextTick()
    expect(view.get('.verification').text()).toBe('023456')
    events.get('desktop-state')?.({ phase: 'approved', connected: true, verificationCode: '023456' })
    await view.vm.$nextTick()
    expect(view.find('.verification').exists()).toBe(false)
    expect(view.text()).toContain('已连接')
    view.unmount()
    expect(stop).toHaveBeenCalledTimes(7)
  })

  it('collects and copies clipboard entries with origin only after opt in', async () => {
    const view = mount(App)
    await flushPromises()
    events.get('clipboard-changed')?.(null)
    expect(invoke).not.toHaveBeenCalledWith('read_clipboard')
    expect(invoke).not.toHaveBeenCalledWith('set_clipboard_monitoring', { enabled: true })
    vi.mocked(invoke).mockResolvedValue({ text: '本机文本', sourceApp: '编辑器', originId: 'original-origin' })
    await view.get('input[type=checkbox]').setValue(true)
    events.get('clipboard-changed')?.(null)
    await flushPromises()
    expect(view.get('.entry').text()).toBe('本机文本')
    await view.get('.entry-meta button').trigger('click')
    expect(invoke).toHaveBeenCalledWith('write_clipboard', { text: '本机文本', originId: 'original-origin' })
    await view.get('input[type=checkbox]').setValue(false)
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('set_clipboard_monitoring', { enabled: false })
    expect(localStorage.getItem('shiloh.desktop.shelf')).toBe('[]')
    view.unmount()
  })

  it('restores opted-in monitoring and disables it on unmount', async () => {
    localStorage.setItem('shiloh.desktop.collect', 'on')
    const view = mount(App)
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('set_clipboard_monitoring', { enabled: true })
    view.unmount()
    await flushPromises()
    expect(invoke).toHaveBeenLastCalledWith('set_clipboard_monitoring', { enabled: false })
  })

  it('passes the invitation file through IPC and displays a generic native enrollment failure', async () => {
    const view = mount(App)
    await flushPromises()
    const input = view.get('input[type=file]')
    const bundle = '{"version":2,"secret":"test-fixture"}'
    Object.defineProperty(input.element, 'files', {
      value: [new File([bundle], 'invitation.json', { type: 'application/json' })],
    })
    await input.trigger('change')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('enroll', { bundle })
    events.get('desktop-enrollment-error')?.('test-fixture')
    await view.vm.$nextTick()
    expect(view.get('.notice').text()).toContain('设备配对失败')
    expect(view.text()).not.toContain('test-fixture')
    view.unmount()
  })

  it('submits pasted invitation JSON or shiloh:// link directly and supports one-click clipboard paste', async () => {
    const view = mount(App)
    await flushPromises()
    const link = 'shiloh://enroll?bundle=eyJ2ZXJzaW9uIjoyfQ'
    await view.get('.invite-input').setValue(`  ${link}  `)
    await view.get('[data-testid="enroll-paste-submit"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('enroll', { bundle: link })
    expect((view.get('.invite-input').element as HTMLInputElement).value).toBe('')

    const json = '{"version":2,"hub":"https://hub.example"}'
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'read_clipboard') return { text: json, sourceApp: 'Browser' }
      return { phase: 'unenrolled', connected: false }
    })
    await view.get('[data-testid="enroll-clipboard-submit"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('read_clipboard')
    expect(invoke).toHaveBeenCalledWith('enroll', { bundle: json })
    view.unmount()
  })

  it('shows a startup enrollment failure from native state after an early event', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ phase: 'error', connected: false, lastError: 'native failure' })
    const view = mount(App)
    await flushPromises()
    expect(view.get('.notice').text()).toContain('设备配对失败')
    expect(view.text()).not.toContain('native failure')
    events.get('desktop-state')?.({ phase: 'pending', connected: false, verificationCode: '054321' })
    await view.vm.$nextTick()
    expect(view.find('.notice').exists()).toBe(false)
    expect(view.get('.verification').text()).toBe('054321')
    view.unmount()
  })

  it('opts into conversions and calls screenshot capture only from its button', async () => {
    const view = mount(App)
    await flushPromises()
    expect(invoke).not.toHaveBeenCalledWith('capture_screen')
    vi.mocked(invoke).mockResolvedValue({ id: 'preview', png: 'iVBORw0KGgoAAA=' })
    await view.get('.screenshot-head button').trigger('click')
    await flushPromises()
    expect(view.get('.screenshot img').attributes('src')).toBe('data:image/png;base64,iVBORw0KGgoAAA=')
    await view.get('nav button:nth-child(2)').trigger('click')
    expect(view.find('textarea').exists()).toBe(false)
    await view.get('input[type=checkbox]').setValue(true)
    await view.get('textarea').setValue('{"hello":true}')
    await view.get('form').trigger('submit')
    expect((view.get('textarea[readonly]').element as HTMLTextAreaElement).value).toContain('"hello": true')
    view.unmount()
  })

  it('requires pairing and a selected peer before starting a native file transfer', async () => {
    const view = mount(App)
    await flushPromises()
    await view.get('.tabs button:nth-child(3)').trigger('click')
    expect(view.get('.transfer').text()).toContain('配对此设备后')
    expect(invoke).not.toHaveBeenCalledWith('direct_state')
    const direct = {
      enabled: false, publicEnabled: false, publicEndpoint: '', phase: 'disabled',
      received: 0, maxBytes: 2 * 1024 ** 3,
      peers: [{ deviceId: 'peer-id', name: '笔记本', route: 'hub', online: false }],
    }
    vi.mocked(invoke).mockResolvedValueOnce(direct)
    events.get('desktop-state')?.({ phase: 'approved', connected: true, deviceId: 'this-device' })
    await flushPromises()
    expect(view.get('.transfer-peer').text()).toContain('离线 · Hub 中转')
    expect(invoke).not.toHaveBeenCalledWith('direct_send', expect.anything())
    expect(invoke).not.toHaveBeenCalledWith('direct_send_text', expect.anything())
    vi.mocked(invoke).mockRejectedValueOnce('private native error details')
    await view.get('.transfer-send-actions button:first-child').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('direct_send', { toDeviceId: 'peer-id' })
    expect(view.get('.transfer-status').text()).toContain('无法发送')
    expect(view.get('.transfer').text()).not.toContain('private native error details')
    vi.mocked(invoke).mockRejectedValueOnce('direct-clipboard-filtered')
    await view.get('.transfer-send-actions button:last-child').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('direct_send_text', { toDeviceId: 'peer-id' })
    expect(view.get('.transfer-status').text()).toContain('敏感信息')
    vi.mocked(invoke).mockRejectedValueOnce('direct-relay-size-limit')
    await view.get('.transfer-send-actions button:first-child').trigger('click')
    await flushPromises()
    expect(view.get('.transfer-status').text()).toContain('超过 50 MiB 的文件无法通过 Hub 中转')
    expect(view.find('.transfer input[type=file]').exists()).toBe(false)
    view.unmount()
  })

  it('checks for updates, shows progress, and triggers one-click install', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'desktop_state') return { phase: 'approved', connected: true, deviceId: 'dev-1' }
      if (command === 'app_version') return '0.2.0'
      if (command === 'autostart_enabled') return false
      if (command === 'pet_prefs') return { size: 72, opacity: 1, orb: false, docked: false, passthrough: false }
      if (command === 'commander_shortcut') return 'Ctrl+Shift+Space'
      if (command === 'check_update') {
        return { available: true, currentVersion: '0.2.0', version: '0.2.1', notes: 'Bug fixes and smoother pet drag' }
      }
      if (command === 'install_update') return undefined
      return undefined
    })
    const view = mount(App)
    await flushPromises()
    await view.get('.tabs button:nth-child(4)').trigger('click')
    await flushPromises()
    expect(view.get('[data-testid="app-version"]').text()).toContain('0.2.0')
    await view.get('[data-testid="check-update-btn"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('check_update')
    expect(view.get('[data-testid="update-available-title"]').text()).toContain('0.2.1')
    expect(view.text()).toContain('Bug fixes and smoother pet drag')
    await view.get('[data-testid="install-update-btn"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('install_update')
    events.get('update-progress')?.({ downloaded: 50, total: 100, stage: 'downloading' })
    await view.vm.$nextTick()
    expect(view.get('[data-testid="update-progress"]').text()).toContain('50%')
    events.get('update-progress')?.({ downloaded: 100, total: 100, stage: 'restarting' })
    await view.vm.$nextTick()
    expect(view.get('[data-testid="update-progress"]').text()).toContain('正在重启')
    view.unmount()
  })

  it('toggles autostart and companion preferences in settings', async () => {
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'desktop_state') return { phase: 'approved', connected: true, deviceId: 'dev-1' }
      if (command === 'app_version') return '0.2.0'
      if (command === 'autostart_enabled') return false
      if (command === 'set_autostart') return Boolean(args?.enabled)
      if (command === 'pet_prefs') return { size: 72, opacity: 1, orb: false, docked: false, passthrough: false }
      if (command === 'set_pet_prefs') return { size: 96, opacity: 1, orb: false, docked: false, passthrough: false }
      if (command === 'pet_set_passthrough') return Boolean(args?.enabled)
      return undefined
    })
    const view = mount(App)
    await flushPromises()
    await view.get('.tabs button:nth-child(4)').trigger('click')
    await flushPromises()
    const autostartBox = view.get('[data-testid="autostart-toggle"]')
    expect((autostartBox.element as HTMLInputElement).checked).toBe(false)
    await autostartBox.setValue(true)
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('set_autostart', { enabled: true })

    await view.get('[data-testid="settings-pet-size"]').setValue('96')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('set_pet_prefs', { prefs: { size: 96 } })

    await view.get('[data-testid="settings-pet-passthrough"]').setValue(true)
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_set_passthrough', { enabled: true })
    view.unmount()
  })

  it('requires two-step inline confirmation before unpairing the device', async () => {
    let phase = 'approved'
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'desktop_state') {
        return phase === 'approved'
          ? { phase: 'approved', connected: true, deviceId: 'dev-1' }
          : { phase: 'unenrolled', connected: false }
      }
      if (command === 'unpair_device') {
        phase = 'unenrolled'
        return undefined
      }
      return undefined
    })
    const view = mount(App)
    await flushPromises()
    await view.get('.tabs button:nth-child(4)').trigger('click')
    await flushPromises()
    expect(view.find('[data-testid="unpair-confirm-box"]').exists()).toBe(false)
    await view.get('[data-testid="unpair-button"]').trigger('click')
    expect(view.find('[data-testid="unpair-confirm-box"]').exists()).toBe(true)
    expect(invoke).not.toHaveBeenCalledWith('unpair_device')

    await view.get('[data-testid="unpair-cancel-button"]').trigger('click')
    expect(view.find('[data-testid="unpair-confirm-box"]').exists()).toBe(false)

    await view.get('[data-testid="unpair-button"]').trigger('click')
    await view.get('[data-testid="unpair-confirm-button"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('unpair_device')
    expect(view.find('.pairing').exists()).toBe(true)
    expect(view.find('[data-testid="pairing-card"]').exists()).toBe(false)
    view.unmount()
  })

  it('maps allowlisted enrollment error codes to actionable messages without leaking unknown errors', async () => {
    const view = mount(App)
    await flushPromises()

    vi.mocked(invoke).mockRejectedValueOnce('enroll-invite-expired')
    await view.get('.invite-input').setValue('shiloh://enroll?bundle=expired')
    await view.get('[data-testid="enroll-paste-submit"]').trigger('click')
    await flushPromises()
    expect(view.get('.notice').text()).toContain('此邀请已过期')

    vi.mocked(invoke).mockRejectedValueOnce('enroll-already-paired')
    await view.get('.invite-input').setValue('shiloh://enroll?bundle=paired')
    await view.get('[data-testid="enroll-paste-submit"]').trigger('click')
    await flushPromises()
    expect(view.get('.notice').text()).toContain('本机已有配对记录')

    vi.mocked(invoke).mockRejectedValueOnce('enroll-hub-unreachable')
    await view.get('.invite-input').setValue('shiloh://enroll?bundle=offline')
    await view.get('[data-testid="enroll-paste-submit"]').trigger('click')
    await flushPromises()
    expect(view.get('.notice').text()).toContain('无法连接到中枢服务器')

    vi.mocked(invoke).mockRejectedValueOnce('secret-raw-backend-error-xyz')
    await view.get('.invite-input').setValue('shiloh://enroll?bundle=unknown')
    await view.get('[data-testid="enroll-paste-submit"]').trigger('click')
    await flushPromises()
    expect(view.get('.notice').text()).toContain('无法使用此邀请')
    expect(view.text()).not.toContain('secret-raw-backend-error-xyz')

    events.get('desktop-enrollment-error')?.('enroll-hub-rejected')
    await view.vm.$nextTick()
    expect(view.get('.notice').text()).toContain('中枢拒绝了此邀请')
    view.unmount()
  })

  it('shows hero quick actions when connected and triggers pet_reset_position from hero and settings', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'desktop_state') return { phase: 'approved', connected: true, deviceId: 'dev-1' }
      if (command === 'pet_reset_position') return { size: 72, opacity: 1, orb: false, docked: false, passthrough: false }
      if (command === 'pet_prefs') return { size: 72, opacity: 1, orb: false, docked: false, passthrough: false }
      return undefined
    })
    const view = mount(App)
    await flushPromises()

    await view.get('[data-testid="hero-commander"]').trigger('click')
    expect(invoke).toHaveBeenCalledWith('open_companion_window', { target: 'commander' })

    await view.get('[data-testid="hero-toggle-pet"]').trigger('click')
    expect(invoke).toHaveBeenCalledWith('open_companion_window', { target: 'pet' })

    await view.get('[data-testid="hero-reset-pet"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_reset_position')

    await view.get('.tabs button:nth-child(4)').trigger('click')
    await flushPromises()
    vi.mocked(invoke).mockClear()
    await view.get('[data-testid="settings-pet-reset-pos"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_reset_position')
    view.unmount()
  })

  it('displays Hespera brand, keeps inviteText on failure, and retries with inline HTTP toggle', async () => {
    const view = mount(App)
    await flushPromises()
    expect(view.get('.brand').text()).toContain('Hespera')
    expect(view.get('.brand').text()).not.toContain('Shiloh')
    expect(view.find('[data-testid="inline-http-option"]').exists()).toBe(false)

    const httpInvite = JSON.stringify({ hub: 'http://192.168.1.20:8080' })
    await view.get('.invite-input').setValue(httpInvite)
    expect(view.find('[data-testid="inline-http-option"]').exists()).toBe(true)

    vi.mocked(invoke).mockRejectedValueOnce('enroll-https-required')
    await view.get('[data-testid="enroll-paste-submit"]').trigger('click')
    await flushPromises()
    expect((view.get('.invite-input').element as HTMLInputElement).value).toBe(httpInvite)
    expect(view.get('.notice').text()).toContain('HTTPS')

    await view.get('[data-testid="inline-http-toggle"]').setValue(true)
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'enroll') return undefined
      return { phase: 'pending', connected: false, verificationCode: '123456' }
    })
    await view.get('[data-testid="inline-http-retry"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('enroll', { bundle: httpInvite, allowInsecureHttp: true })
    expect(view.find('.verification').exists()).toBe(true)

    view.unmount()
  })

  it('preserves pasted clipboard invitation in input on failure and shows inline HTTP toggle on enroll-https-required', async () => {
    const view = mount(App)
    await flushPromises()
    const encoded = Buffer.from(JSON.stringify({ hub: 'http://192.168.1.20:8080' })).toString('base64url')
    const bundle = `shiloh://enroll?bundle=${encoded}`
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'read_clipboard') return { text: bundle, sourceApp: 'Browser' }
      if (command === 'enroll') throw 'enroll-https-required'
      return { phase: 'unenrolled', connected: false }
    })
    await view.get('[data-testid="enroll-clipboard-submit"]').trigger('click')
    await flushPromises()
    expect((view.get('.invite-input').element as HTMLInputElement).value).toBe(bundle)
    expect(view.find('[data-testid="inline-http-option"]').exists()).toBe(true)

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'enroll') return undefined
      return { phase: 'unenrolled', connected: false }
    })
    await view.get('[data-testid="inline-http-toggle"]').setValue(true)
    await view.get('[data-testid="inline-http-retry"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('enroll', { bundle, allowInsecureHttp: true })
    expect((view.get('.invite-input').element as HTMLInputElement).value).toBe('')
    view.unmount()
  })

  it('offers local HTTP permission for pasted and retained deep-link invitations', async () => {
    let pendingLink = true
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'pending_enrollment_link') return pendingLink
      if (command === 'retry_enrollment_link') { pendingLink = false; return undefined }
      return { phase: pendingLink ? 'error' : 'pending', connected: false,
        ...(pendingLink ? { lastError: 'enroll-https-required' } : { verificationCode: '123456' }) }
    })
    const view = mount(App)
    await flushPromises()
    expect(view.get('.invite-input').element).toHaveProperty('value', '')
    expect(view.get('[data-testid="inline-http-retry"]').attributes()).toHaveProperty('disabled')
    await view.get('[data-testid="inline-http-toggle"]').setValue(true)
    await view.get('[data-testid="inline-http-retry"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('retry_enrollment_link', { allowInsecureHttp: true })
    expect(view.get('.verification').text()).toBe('123456')
    view.unmount()
  })

  it('selects and updates the settings card for all tray check outcomes', async () => {
    const view = mount(App)
    await flushPromises()
    const cases = [
      [{ status: 'available', info: { available: true, currentVersion: '0.2.3', version: '0.2.4' } }, '0.2.4'],
      [{ status: 'current', info: { available: false, currentVersion: '0.2.3' } }, '已是最新版本'],
      [{ status: 'error', code: 'update-check-timeout' }, '检查更新超时'],
    ] as const
    for (const [result, label] of cases) {
      await view.get('.tabs button:first-child').trigger('click')
      expect(view.find('[data-testid="update-card"]').exists()).toBe(false)
      events.get('update-check-result')?.(result)
      await flushPromises()
      expect(view.get('[data-testid="update-card"]').text()).toContain(label)
    }
    view.unmount()
  })

  it('keeps paired devices out of the re-pair form during transient reconnect errors', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      phase: 'error',
      connected: false,
      deviceId: 'node-12345678-1234-4234-8234-1234567890ab',
      lastError: 'enroll-reconnecting',
    })
    const view = mount(App)
    await flushPromises()
    expect(view.get('#hero-title').text()).toContain('已配对（正在重连）')
    expect(view.get('.status').text()).toContain('正在重连')
    expect(view.find('.invite-input').exists()).toBe(false)
    expect(view.find('.notice').exists()).toBe(false)
    expect(view.text()).toContain('node-12345678-1234-4234-8234-1234567890ab')

    events.get('desktop-state')?.({
      phase: 'error',
      connected: false,
      deviceId: 'node-12345678-1234-4234-8234-1234567890ab',
      lastError: 'enroll-hub-unreachable',
    })
    await view.vm.$nextTick()
    expect(view.find('.invite-input').exists()).toBe(false)
    expect(view.get('.notice').text()).toContain('无法连接到中枢服务器')
    view.unmount()
  })

  it('preserves stored credentials on vault errors and explains macOS legacy Keychain lock clearly', async () => {
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'desktop_state') {
        return { phase: 'error', connected: false, lastError: 'enroll-identity-invalid' }
      }
      return undefined
    })
    const corruptView = mount(App)
    await flushPromises()
    expect(corruptView.get('#hero-title').text()).toContain('无法读取本机配对凭证')
    expect(corruptView.get('.notice').text()).toContain('无法解析')
    expect(corruptView.find('.invite-input').exists()).toBe(false)
    corruptView.unmount()

    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'desktop_state') {
        return { phase: 'error', connected: false, lastError: 'enroll-vault-legacy-locked' }
      }
      return undefined
    })
    const lockedView = mount(App)
    await flushPromises()
    expect(lockedView.get('#hero-title').text()).toContain('无法读取本机配对凭证')
    expect(lockedView.get('.notice').text()).toContain('macOS 钥匙串')
    expect(lockedView.find('.invite-input').exists()).toBe(true)
    lockedView.unmount()
  })
})
