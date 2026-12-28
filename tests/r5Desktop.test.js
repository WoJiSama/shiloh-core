import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'

const root = new URL('../', import.meta.url)
const desktop = new URL('clients/desktop-tauri/', root)
const native = new URL('src-tauri/', desktop)
const rust = new URL('src/', native)
const read = (path, directory) => readFileSync(new URL(path, directory), 'utf8')
const json = (path, directory) => JSON.parse(read(path, directory))
const main = read('main.rs', rust)
const enrollment = read('enrollment.rs', rust)
const clipboard = read('clipboard.rs', rust)
const clipboardSync = read('clipboard_sync.rs', rust)
const screen = read('screen.rs', rust)
const transport = read('transport.rs', rust)
const config = json('tauri.conf.json', native)
const acl = json('capabilities/default.json', native)
const view = read('ui/src/App.vue', desktop)
const sorted = values => [...values].sort()
const allCommands = [
  'capture_screen', 'desktop_state', 'direct_configure', 'direct_open_received', 'direct_send', 'direct_send_text', 'direct_state', 'enroll', 'hide_window',
  'read_clipboard', 'set_clipboard_monitoring', 'sync_clipboard', 'write_clipboard',
]
const commandArguments = {
  capture_screen: [],
  desktop_state: [],
  direct_configure: ['enabled','publicEnabled','publicEndpoint'],
  direct_open_received: [],
  direct_send: ['toDeviceId'],
  direct_send_text: ['toDeviceId'],
  direct_state: [],
  enroll: ['bundle'],
  hide_window: [],
  read_clipboard: [],
  set_clipboard_monitoring: ['enabled'],
  sync_clipboard: ['command', 'deviceId'],
  write_clipboard: ['originId', 'text'],
}

function appCalls(callee) {
  return [view,read('ui/src/ClipboardSync.vue',desktop),read('ui/src/DeviceTransfer.vue',desktop)].flatMap(component=>componentCalls(callee,component))
}
function componentCalls(callee,view) {
  const script = /<script\b[^>]*>([\s\S]*?)<\/script>/u.exec(view)?.[1]
  assert.ok(script, 'The packaged Vue view has a script')
  const source = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true)
  const calls = []
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) {
      const [name, argument] = node.arguments
      assert.ok(name && ts.isStringLiteral(name), `${callee} uses a literal command or event name`)
      calls.push({ name: name.text, argument })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return calls
}

test('Vue calls only registered Tauri commands with matching argument names', () => {
  const nativeSignatures = new Map()
  for (const source of [main, clipboard, clipboardSync, screen, read('direct.rs',rust)]) {
    const declarations = source.matchAll(/#\[tauri::command\]\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)/gu)
    for (const [, name, parameters] of declarations) {
      const argumentsFromWebview = [...parameters.matchAll(/\b(\w+)\s*:\s*(String|bool|Command)\b/gu)]
        .map(([, argument]) => argument.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase()))
      nativeSignatures.set(name, sorted(argumentsFromWebview))
    }
  }
  assert.deepEqual(sorted(nativeSignatures.keys()), allCommands)
  const registration = /generate_handler!\s*\[([^\]]+)\]/u.exec(main)?.[1]
  assert.ok(registration)
  assert.deepEqual(sorted(registration.split(',').map(path => path.trim().split('::').at(-1)).filter(Boolean)), allCommands)
  const buildCommands = /const COMMANDS:[^=]+=\s*&?\[([^\]]+)\]/u.exec(read('build.rs', native))?.[1]
  assert.ok(buildCommands)
  assert.deepEqual(sorted([...buildCommands.matchAll(/"(\w+)"/gu)].map(match => match[1])), allCommands)

  const calls = appCalls('invoke')
  assert.deepEqual(sorted(new Set(calls.map(call => call.name))), allCommands)
  for (const { name, argument } of calls) {
    let keys = []
    if (argument) {
      assert.ok(ts.isObjectLiteralExpression(argument), `${name} argument must be a named object`)
      keys = sorted(argument.properties.map(property => {
        assert.ok(property.name && ts.isIdentifier(property.name))
        return property.name.text
      }))
    }
    assert.deepEqual(keys, commandArguments[name], name)
    assert.deepEqual(keys, nativeSignatures.get(name), name)
  }
  const events = sorted(new Set(appCalls('listen').map(call => call.name)))
  assert.deepEqual(events, ['clipboard-changed', 'desktop-enrollment-error', 'desktop-state'])
  const emitted = new Set([...main.concat(clipboard, enrollment).matchAll(/\.emit\("(.*?)"/gu)].map(match => match[1]))
  for (const event of events) assert.ok(emitted.has(event), event)
})

test('only the packaged main window receives the local IPC permissions', () => {
  assert.deepEqual(acl.windows, ['main'])
  assert.deepEqual(config.app.windows.map(window => window.label), ['main'])
  assert.ok(config.app.windows.every(window => !window.url || window.url === 'index.html'))
  assert.equal(acl.remote, undefined)
  assert.notEqual(acl.local, false)
  assert.equal(config.app.withGlobalTauri, true)
  assert.deepEqual(sorted(acl.permissions), sorted([
    'core:event:allow-listen', 'core:event:allow-unlisten', 'core:window:allow-start-dragging',
    ...allCommands.map(command => 'allow-' + command.replaceAll('_', '-')),
  ]))

  const csp = Object.fromEntries(config.app.security.csp.split(';').map(directive => directive.trim().split(/\s+/u))
    .filter(([directive]) => directive)
    .map(([directive, ...sources]) => [directive, sorted(sources)]))
  assert.deepEqual(csp, {
    'default-src': ["'self'"],
    'connect-src': sorted(["'self'", 'ipc:', 'http://ipc.localhost']),
    'script-src': ["'self'"],
    'style-src': ["'self'"],
    'img-src': ["'self'", 'data:'],
    'object-src': ["'none'"],
    'frame-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
  })
})

test('platform registrations route shiloh links into the same validated enrollment path', () => {
  assert.deepEqual(config.plugins['deep-link'].desktop.schemes, ['shiloh'])
  const desktopEntry = read(config.bundle.linux.deb.desktopTemplate, native)
  assert.equal(config.bundle.linux.rpm.desktopTemplate, config.bundle.linux.deb.desktopTemplate)
  assert.match(desktopEntry, /^MimeType=x-scheme-handler\/shiloh;\s*$/mu)
  assert.match(desktopEntry, /^Exec=.* %u\s*$/mu)
  assert.match(main, /tauri_plugin_single_instance::init\([\s\S]*?submit_link\(/u)
  assert.match(main, /RunEvent::Opened\s*\{\s*urls\s*\}[\s\S]*?submit_link\(/u)
  assert.match(main, /fn submit_link\([\s\S]*?enrollment::decode_link\([\s\S]*?enrollment::enroll_bundle\(/u)
  assert.match(enrollment, /strip_prefix\("shiloh:\/\/enroll\?bundle="\)/u)
})

test('Tauri consumes the same generated protocol and fixtures as the Hub', () => {
  execFileSync(process.execPath, ['scripts/generate-device-protocol.mjs', '--check'], { cwd: fileURLToPath(root) })
  const schema = json('protocol/v2/schema.json', root)
  const samples = json('protocol/v2/samples.json', root)
  const typeNames = schema.oneOf.map(branch => schema.$defs[branch.$ref.split('/').at(-1)].properties.type.const)
  assert.deepEqual(sorted(new Set(samples.valid.map(frame => frame.type))), sorted(typeNames))
  const modulePath = /#\[path\s*=\s*"([^"]+)"\]\s*mod protocol;/u.exec(main)?.[1]
  assert.ok(modulePath)
  const generated = new URL(modulePath, rust)
  assert.equal(generated.href, new URL('protocol/v2/generated/device_protocol.rs', root).href)
  const generatedSource = readFileSync(generated, 'utf8')
  const include = /include_str!\("([^"]+)"\)/u.exec(generatedSource)?.[1]
  assert.ok(include)
  assert.equal(new URL(include, generated).href, new URL('protocol/v2/samples.json', root).href)
  assert.match(generatedSource, /DeviceProtocolV2Frame::decode\(&sample\.to_string\(\)\)/u)
  assert.match(generatedSource, /samples\["invalidShape"\][^\n]+samples\["invalidValues"\]/u)
  const hubTest = read('tests/typescript/wsDeviceV2Server.test.ts', root)
  assert.match(hubTest, /readFileSync\('protocol\/v2\/samples\.json'/u)
  assert.match(hubTest, /parseDeviceProtocolV2Frame\(JSON\.stringify\(frame\)\)/u)
  assert.match(transport, /protocol::\{[^}]*DeviceProtocolV2Frame as Frame/u)
  assert.match(transport, /Message::Text\(text\)\)\)\s*=>\s*Frame::decode\(/u)
  const wsPath = /DEVICE_PROTOCOL_V2_PATH\s*=\s*'([^']+)'/u.exec(read(
    'packages/core/control-plane/devices/domain/deviceProtocolV2.ts', root,
  ))?.[1]
  assert.ok(wsPath)
  assert.ok(transport.includes(JSON.stringify(wsPath)))
})

test('remote frames cannot carry shell commands or bypass negotiated, unexpired dispatch', () => {
  const { $defs } = json('protocol/v2/schema.json', root)
  const claims = ['capability', 'executionId', 'expiresAt', 'leaseGeneration', 'profileId', 'taskId', 'type', 'workspaceId']
  for (const [definition, extra] of [
    [$defs.Job, []], [$defs.Cancel, ['jobCapability', 'jobRiskTier']],
  ]) {
    assert.equal(definition.additionalProperties, false)
    assert.deepEqual(sorted(Object.keys(definition.properties)), sorted([...claims, ...extra, 'artifactId', 'sessionId']))
  }
  assert.deepEqual($defs.JobCapability.enum, ['device.status', 'session.index', 'session.collect', 'artifact.metadata', 'cli.resume'])
  assert.deepEqual($defs.CancelCapability.enum, ['cli.cancel'])
  assert.match(transport, /Frame::Job\s*\{[^}]+\}\s*if\s+receipts_enabled\s*&&\s*expires_at\s*>\s*now_ms\(\)\s*&&\s*negotiated\.contains_key\(cap_name\(capability\)\)\s*=>\s*\{\s*dispatch\.submit/u)
  assert.match(transport, /Frame::Cancel\s*\{[^}]+\}\s*if\s+expires_at\s*>\s*now_ms\(\)[\s\S]*?negotiated\.get\("cli.cancel"\)\s*==\s*Some\(&RiskTier::L2ConfirmRequired\)[\s\S]*?dispatch\.submit/u)
})

test('native startup wires tray lifecycle, OS credential storage and verified transports', () => {
  assert.match(main, /TrayIconBuilder::with_id\(/u)
  assert.match(main, /install_tray\(&handle\)/u)
  assert.match(main, /\.on_tray_icon_event\([\s\S]*?toggle_window\(tray\.app_handle\(\)\)/u)
  assert.match(main, /WindowEvent::CloseRequested[\s\S]*?prevent_close\(\)[\s\S]*?window\.hide\(\)/u)
  assert.match(main, /"quit"\s*=>\s*app\.exit\(0\)/u)

  assert.match(enrollment, /use keyring::Entry;/u)
  assert.match(enrollment, /Entry::new\(KEYRING_SERVICE, KEYRING_ACCOUNT\)/u)
  assert.match(enrollment, /keyring\(\)\?\.get_password\(\)/u)
  assert.match(enrollment, /keyring\(\)\?\s*\.set_password\(/u)
  const publicState = /pub struct DesktopState\s*\{([^}]+)\}/u.exec(enrollment)?.[1]
  assert.ok(publicState)
  assert.doesNotMatch(publicState, /\b(token|secret|hub|identity)\b/u)

  const manifest = read('Cargo.toml', native)
  assert.match(manifest, /^keyring\s*=.+\["apple-native", "windows-native", "sync-secret-service"/mu)
  assert.match(manifest, /^reqwest\s*=.+default-features\s*=\s*false.+"rustls-tls(?:-(?:native|webpki)-roots)?"/mu)
  assert.match(manifest, /^tokio-tungstenite\s*=.+"rustls-tls-(?:native|webpki)-roots"/mu)
  assert.match(enrollment, /\.redirect\(reqwest::redirect::Policy::none\(\)\)/u)
  assert.match(enrollment, /if url\.scheme\(\) == "http"\s*\{[\s\S]+?Ipv4Addr::LOCALHOST[\s\S]+?address\.is_loopback\(\)[\s\S]+?else if url\.scheme\(\) != "https"/u)
  assert.doesNotMatch(enrollment.concat(transport), /danger_accept_invalid_(?:certs|hostnames)|NoCertificateVerification|connect_async_tls_with_config/u)
  assert.match(transport, /enrollment::endpoint\(&identity\.hub, "\/ws\/devices\/v2"\)/u)
  assert.match(transport, /url\.scheme\(\) == "https"\s*\{\s*"wss"\s*\}/u)
  assert.match(transport, /connect_async_with_config\(url\.as_str\(\),\s*Some\(config\),\s*true\)/u)
})

test('receipt recovery and record delivery remain separate from local executable authorization', () => {
  const jobs = read('jobs.rs',rust)
  const collection = read('collection.rs',rust)
  assert.match(jobs,/id TEXT PRIMARY KEY, generation INTEGER NOT NULL/u)
  assert.match(jobs,/WHERE receipt IS NULL[\s\S]*ReceiptStatus::Unknown/u)
  assert.equal(jobs.match(/Command::new\(/gu)?.length,1)
  assert.match(jobs,/cli\.execution_id != id/u)
  assert.match(jobs,/hex::encode\(hasher\.finalize\(\)\) != expected/u)
  assert.match(jobs,/\.args\(\["exec","--sandbox","read-only","--cd"/u)
  assert.match(jobs,/\.kill_on_drop\(true\)/u)
  assert.match(jobs,/delivery\.grant_hash != hash/u)
  assert.match(jobs,/pub fn acknowledge[\s\S]*INSERT INTO cursors[\s\S]*tx\.commit\(\)/u)
  assert.match(transport,/jobs\.pending_stream[\s\S]*send\(socket, fragment\)[\s\S]*send\(socket, receipt\)/u)
  assert.match(collection,/reparse point denied/u)
  assert.match(collection,/SQLite format 3/u)
  assert.match(collection,/if body && !grant\.export_messages/u)
  assert.match(collection,/read_until\(b'\\n'/u)
  assert.match(collection,/MAX_WINDOW: usize = 128 \* 1024/u)
  assert.match(collection,/MAX_RECORDS: usize = 32/u)
  assert.doesNotMatch(jobs,/child\.stdout[\s\S]*?println!\(/u)
})
