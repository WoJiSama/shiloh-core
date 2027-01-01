import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const companionDir = fileURLToPath(new URL('../../../clients/windows-companion/', import.meta.url))
const readSource = (name: string) => readFile(join(companionDir, name), 'utf8')

test('the Windows companion project targets PerMonitorV2 WinForms with the four native forms', async () => {
  const files = await readdir(companionDir)
  for (const file of [
    'ShilohCompanion.csproj', 'Program.cs', 'NativeMethods.cs', 'CompanionBridgeClient.cs',
    'PetWidgetForm.cs', 'SpeechBubbleForm.cs', 'CompanionChatForm.cs', 'ScreenSnipForm.cs',
  ]) assert.ok(files.includes(file), file)
  assert.ok(!files.includes('CompanionForm.cs'))

  const project = await readSource('ShilohCompanion.csproj')
  for (const [name, value] of [
    ['TargetFramework', 'net9.0-windows'], ['UseWindowsForms', 'true'], ['OutputType', 'WinExe'],
    ['ApplicationHighDpiMode', 'PerMonitorV2'], ['AssemblyTitle', 'Hespera Companion'], ['Product', 'Hespera'],
  ]) assert.ok(project.includes(`<${name}>${value}</${name}>`), name)
  assert.match(project, /<PackageReference Include="Microsoft\.Web\.WebView2" Version="1\.0\.3179\.45"/u)
})

test('native bridge requests and WebView2 messages stay on the validated loopback origin', async () => {
  const [bridge, chat] = await Promise.all([
    readSource('CompanionBridgeClient.cs'), readSource('CompanionChatForm.cs'),
  ])
  assert.match(bridge, /http:\/\/127\.0\.0\.1:/u)
  assert.match(bridge, /port is < 1 or > 65535/u)
  assert.match(bridge, /uri\.Host != "127\.0\.0\.1".*uri\.Port != session\.Port/u)
  assert.match(bridge, /schema != 1/u)
  assert.match(bridge, /Length: 64.*Uri\.IsHexDigit/u)
  assert.match(bridge, /process\.HasExited/u)
  assert.match(bridge, /UseProxy = false/u)
  assert.match(bridge, /AllowAutoRedirect = false/u)
  assert.match(bridge, /request\.Headers\.Add\("X-Companion-Token", session\.Token\)/u)
  for (const path of ['/api/events', '/api/avatar/', '/api/approval', '/api/context/external-window']) {
    assert.ok(bridge.includes(path), path)
  }
  for (const event of ['state', 'mood', 'bubble', 'avatar_updated']) assert.ok(bridge.includes(`case "${event}"`), event)
  assert.match(chat, /!IsCompanionUrl\(e\.Source\)/u)
  assert.match(chat, /JsonDocument\.Parse\(e\.WebMessageAsJson\)/u)
})

test('native chrome preserves non-activating bubbles, Acrylic resizing and the capture bridge', async () => {
  const [bubble, chat, snip, native] = await Promise.all([
    readSource('SpeechBubbleForm.cs'), readSource('CompanionChatForm.cs'),
    readSource('ScreenSnipForm.cs'), readSource('NativeMethods.cs'),
  ])
  assert.match(bubble, /ShowWithoutActivation => true/u)
  assert.match(bubble, /ExStyle\s*\|=\s*NativeMethods\.WS_EX_NOACTIVATE\s*\|\s*NativeMethods\.WS_EX_TOOLWINDOW/u)
  assert.match(native, /WS_EX_NOACTIVATE = 0x08000000/u)
  assert.match(chat, /DWMWA_SYSTEMBACKDROP_TYPE,[\s\S]*?DWMSBT_TRANSIENTWINDOW/u)
  assert.match(chat, /DefaultBackgroundColor = Color\.Transparent/u)
  assert.match(chat, /message\.Msg == NativeMethods\.WM_NCHITTEST/u)
  assert.match(chat, /!Visible \|\| !bridge\.AllowScreenCapture/u)
  assert.match(snip, /SystemInformation\.VirtualScreen/u)
  assert.match(snip, /desktop\.Clone\(selection/u)
  for (const type of ['hide', 'set_pinned', 'drag_start', 'open_url', 'open_avatars_dir', 'request_screen_capture']) {
    assert.ok(chat.includes(`case "${type}"`), type)
  }
  for (const hook of ['FocusInput', 'AttachCapture', 'CaptureCancelled', 'OpenBubbleContext']) {
    assert.match(chat, new RegExp(`window\\.__shiloh${hook} && window\\.__shiloh${hook}\\(`, 'u'))
  }
})

test('the launcher IPC and the tray and pet hotkey menu preserve the established entry points', async () => {
  const [program, pet] = await Promise.all([readSource('Program.cs'), readSource('PetWidgetForm.cs')])
  assert.match(pet, /打开 Hespera Hub 控制台/u)
  assert.match(pet, /Text = "Hespera 桌面伴侣"/u)
  assert.match(await readSource('CompanionChatForm.cs'), /Text = "Hespera";/u)
  assert.match(await readSource('ScreenSnipForm.cs'), /Text = "Hespera 截图";/u)
  for (const flag of ['--state-dir', '--session-file', '--show', '--stop']) assert.ok(program.includes(`"${flag}"`), flag)
  for (const name of ['Mutex', 'Ready', 'Toggle', 'Stop.{pid}']) {
    assert.ok(program.includes(`Local\\ShilohDesktopCompanion${name}`), name)
  }
  assert.match(program, /new EventWaitHandle\(false, EventResetMode\.AutoReset, ToggleEventName\)/u)
  assert.match(program, /new PetWidgetForm[\s\S]*?_ = form\.Handle;[\s\S]*?ready\.Set\(\);[\s\S]*?form\.Start\(show\)[\s\S]*?Application\.Run\(\)/u)
  assert.match(pet, /new\("alt_grave", "Alt\+`", .*?MOD_ALT, VK_OEM_3\)/u)
  assert.match(pet, /VK_OEM_3 = 0xC0/u)
  assert.match(pet, /"ctrl_alt_k"[\s\S]*?"ctrl_alt_s"[\s\S]*?"alt_q"[\s\S]*?"alt_space"/u)
  for (const feature of ['companion-hotkey.json', '切换快捷键', 'hotkeyMenu.DropDownItems.Add', 'RegisterHotKey']) {
    assert.ok(pet.includes(feature), feature)
  }
  assert.equal([...pet.matchAll(/ContextMenuStrip = trayMenu/gu)].length, 2)
})

test('Windows companion sources contain no legacy product names or hardcoded credentials', async () => {
  const files = await readdir(companionDir, { withFileTypes: true })
  const prohibited = [
    /\bbl-(?:chat|agent)\b|贾维斯/iu,
    /\b(?:password|passwd|secret|api_?key|(?:access_?|auth_?)?token)\s*[:=]\s*(['"])[^'"\r\n]+\1/iu,
    /https?:\/\/[^/\s'":@]+:[^/\s'"@]+@/iu,
    /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:ghp_|sk-proj-|AKIA)[A-Za-z0-9_-]{16,}/u,
    /"\b[a-f0-9]{64}\b"/iu,
  ]
  for (const file of files.filter(entry => entry.isFile())) {
    const source = await readSource(file.name)
    for (const pattern of prohibited) assert.doesNotMatch(source, pattern, file.name)
  }
})
