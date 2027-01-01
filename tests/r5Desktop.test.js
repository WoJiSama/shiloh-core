import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'

const root = new URL('../', import.meta.url)
const desktop = new URL('clients/desktop-tauri/', root)
const native = new URL('src-tauri/', desktop)
const rust = new URL('src/', native)
const read = (path, directory) => readFileSync(new URL(path, directory), 'utf8')
const json = (path, directory) => JSON.parse(read(path, directory))
const main = read('main.rs', rust)
const enrollment = read('enrollment.rs', rust)
const screen = read('screen.rs', rust)
const transport = read('transport.rs', rust)
const config = json('tauri.conf.json', native)
test('Hespera labels stay independent of the installed macOS bundle and protocol identifiers', () => {
  assert.equal(config.productName, 'Hespera')
  assert.match(read('console/README.md', root), /Hespera 控制台/u)
  assert.equal((read('scripts/install-local-ops-node.mjs', root).match(/Owner Web Hespera/gu) ?? []).length, 2)
  assert.equal(config.identifier, 'app.shiloh.desktop')
  assert.deepEqual(config.app.windows.map(window => window.title), ['Hespera', 'Hespera Companion', 'Hespera Quick Controls'])
  assert.match(main, /Open Hespera \/ 打开主窗口/u)
  assert.match(main, /\.tooltip\("Hespera"\)/u)
  assert.match(read('shiloh.desktop.hbs', native), /^Name=Hespera$/mu)
  const mac = json('tauri.macos.conf.json', native)
  const release = read('.github/workflows/desktop-release.yml', root)
  assert.equal(mac.productName, 'Shiloh Desktop')
  assert.ok(release.includes('macos/' + mac.productName + '.app'))
  assert.match(read('Info.plist', native), /CFBundleDisplayName<\/key>\s*<string>Hespera<\/string>/u)
  assert.equal((release.match(/plutil -extract CFBundleDisplayName/g) ?? []).length, 2)
  const publish = parseYaml(release).jobs['publish-release'].steps.find(step => step.run?.includes('release-notes.md'))
  assert.match(publish.run, /## Hespera Desktop[\s\S]*### Pairing With Your Hespera Hub\n1\. Open your Hespera Console/u)
  assert.doesNotMatch(release, /(?:## |--title "|your |In \*\*)Shiloh/iu)
})

test('macOS release paths explicitly load the compatibility bundle name', () => {
  const jobs = parseYaml(read('.github/workflows/desktop-release.yml', root)).jobs
  const matrix = jobs.builds.steps.find(step => step.name === 'Bundle installer')
  const fast = jobs['build-mac'].steps.find(step => step.name === 'Bundle macOS Apple Silicon app and dmg')
  const preview = jobs['signed-release'].steps.find(step => step.name === 'Build preview package')
  assert.match(preview.run, /if \[ "\$RUNNER_OS" = "macOS" \]; then config\+=\(--config src-tauri\/tauri\.macos\.conf\.json\); fi/u)
  assert.match(preview.run, /tauri build --bundles "\$BUNDLE" "\$\{config\[@\]\}" -- --locked/u)
  assert.match(matrix.run, /if \[ "\$BUNDLE" = "dmg" \]; then\s+config\+=\(--config src-tauri\/tauri\.macos\.conf\.json\)/u)
  assert.match(fast.run, /--config src-tauri\/tauri\.macos\.conf\.json/u)
  assert.ok(jobs['build-mac'].steps.some(step => step.run?.includes('../../tests/desktopReleaseAssets.test.js')))
  assert.match(screen, /"hespera-screenshot\.png"/u)
})

test('desktop latest release selection follows successful updater asset preparation', () => {
  const jobs = parseYaml(read('.github/workflows/desktop-release.yml', root)).jobs
  const publish = jobs['publish-release'].steps.find(step => step.name?.includes('publish')).run
  assert.match(publish, /set -euo pipefail[\s\S]*prepare release-assets[\s\S]*latest=--latest=false\nif \[ -f release-assets\/latest\.json \]; then latest=--latest; fi[\s\S]*--prerelease=false "\$latest"/u)
  assert.match(jobs['publish-mac-release'].steps.find(step => step.run).run, /--prerelease --latest=false/u)
})

test('complete plan patterns and contract cases stay aligned across Rust and TypeScript', () => {
  const jobs = read('jobs.rs', rust)
  const cli = read('packages/core/control-plane/jobs/cliLiveWindow.ts', root)
  const patterns = Array.from(cli.matchAll(/^const (?:planMarker|tokenField|tokenPrice|priceUnit) = \/(.+)\/g?iu$/gmu), match => match[1])
  const plan = jobs.slice(jobs.indexOf('static PROTECTED_TEXT:'), jobs.indexOf('struct Delivery'))
  assert.equal(patterns.length, 4)
  assert.deepEqual(Array.from(plan.matchAll(/r"\(\?i\)([^"]+)"/gu), match => match[1]), patterns)
  assert.ok(jobs.includes('include_str!("../../../../tests/fixtures/desktopWorkflowPlans.json")'))
  assert.match(jobs, /shareable_plan\(text\) && !text\.contains\(identity\.token\.as_str\(\)\)/u)
})

test('both desktop CLI entry points spawn only through the cancellable lease gate', () => {
  const jobs = read('jobs.rs', rust)
  for (const fn of ['execute_headless', 'execute_codex']) {
    const entry = jobs.split('async fn ' + fn + '(')[1].split('\n}')[0]
    assert.equal(entry.match(/command\.spawn\(\)/gu)?.length, 1)
    assert.match(entry, /guarded_spawn\(expiry, stopped\.as_mut\(\), &check, now_ms,\s*[^;]*\|\| command\.spawn\(\)\)\.await/u)
  }
  assert.match(jobs, /async \{ adapter != "agy" \|\| agy_idle\(\)\.await \}/u)
})

test('desktop replay SQL gives grace only to durable workflow receipts without file delivery', () => {
  const jobs = read('jobs.rs', rust)
  const predicate = jobs.match(/const REPLAYABLE_RECEIPT: &str = "([^"]+)"/u)[1]
  const grace = 24 * 60 * 60 * 1000
  const now = 3 * grace
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE runs (id TEXT, request TEXT, expiry INTEGER, receipt TEXT, acknowledged INTEGER, delivery TEXT)')
    const insert = db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)')
    const workflow = JSON.stringify({ type: 'cli_turn_offer', adapter: 'codex', mode: 'read_only', continueSession: false })
    const legacy = JSON.stringify({ type: 'cli_turn_offer' })
    const job = JSON.stringify({ type: 'job' })
    const receipt = JSON.stringify({ type: 'receipt', status: 'succeeded' })
    insert.run('online', job, now + 1, receipt, 0, null)
    insert.run('recent-workflow', workflow, now - 1, receipt, 0, null)
    insert.run('boundary', workflow, now - grace, receipt, 0, null)
    insert.run('expired-job', job, now - 1, receipt, 0, null)
    insert.run('expired-remote-turn', legacy, now - 1, receipt, 0, null)
    insert.run('not-final', workflow, now - 1, null, 0, null)
    insert.run('acknowledged', workflow, now - 1, receipt, 1, null)
    insert.run('file-delivery', workflow, now - 1, receipt, 0, '{}')
    insert.run('artifact', workflow, now - 1, JSON.stringify({ type: 'receipt', status: 'succeeded', artifactId: 'file' }), 0, null)
    assert.deepEqual(db.prepare('SELECT id FROM runs WHERE ' + predicate + ' ORDER BY id')
      .all({ 1: now, 2: now - grace }).map(row => row.id), ['online', 'recent-workflow'])
  } finally {
    db.close()
  }
})

test('desktop fences delayed welcomes and acknowledges startup failures without a new local turn', () => {
  assert.match(enrollment, /fn advance\(&mut self\)[\s\S]*self\.cancelled\.cancel\(\)[\s\S]*CancellationToken::new\(\)/u)
  assert.match(enrollment, /fn unpair[\s\S]*begin_transition\(app, Phase::Unenrolled\)/u)
  assert.match(enrollment, /begin_transition\(app, Phase::Enrolling\)/u)
  assert.match(transport, /generation\.cancelled\.cancelled\(\) => continue/u)
  assert.match(transport, /enrollment\.with_generation\(generation, \|\| \{\s*enrollment\.set\(app, Phase::Approved, Some\(identity\), true\);\s*\}\)\.ok_or\(\(\)\)\?;/u)
  assert.match(read('jobs.rs', rust), /claim_briefing\([^\n]+\) => match result \{[^}]+briefing-not-received/u)
  assert.match(transport, /Frame::ReceiptAck \{[^}]+lease_generation[^}]*\} if receipts_enabled[\s\S]*jobs\.acknowledge\(&execution_id, lease_generation\)/u)
})

const sorted = values => [...values].sort()
const commandArguments = {
  app_version: [],
  autostart_enabled: [],
  cancel_region: [],
  capture_displays: [],
  capture_screen: ['display?'],
  check_update: [],
  commander_shortcut: [],
  companion_discard_drop: ['id'],
  companion_send_drop: ['id','relay','target'],
  desktop_state: [],
  direct_configure: ['enabled','publicEnabled','publicEndpoint'],
  direct_open_received: ['enrollmentEpoch'],
  direct_send: ['enrollmentEpoch','toDeviceId'],
  direct_send_text: ['enrollmentEpoch','toDeviceId'],
  direct_state: [],
  enroll: ['allowInsecureHttp?','bundle'],
  finish_region: ['region'],
  hide_window: [],
  install_update: [],
  open_companion_window: ['target'],
  pending_enrollment_link: [],
  pet_action: ['command'],
  pet_cancel_action: ['requestId'],
  pet_clear_skin: [],
  pet_dock: ['docked'],
  pet_load_skin: [],
  pet_prefs: [],
  pet_reset_position: [],
  pet_save_position: [],
  pet_save_skin: ['frames'],
  pet_set_passthrough: ['enabled'],
  pet_start_drag: [],
  pet_status: [],
  pet_surface: ['expanded','hoverBar?'],
  read_clipboard: [],
  retry_enrollment_link: ['allowInsecureHttp'],
  set_autostart: ['enabled'],
  set_clipboard_monitoring: ['enabled'],
  set_commander_shortcut: ['value'],
  set_pet_prefs: ['prefs'],
  sync_clipboard: ['command','deviceId','enrollmentEpoch'],
  take_update_check_result: [],
  unpair_device: [],
  write_clipboard: ['originId', 'text'],
}
const allCommands = sorted(Object.keys(commandArguments))
const nativeSources = readdirSync(rust).filter(file => file.endsWith('.rs')).map(file => read(file, rust))
const views = {
  main: ['App.vue', 'ClipboardSync.vue', 'DeviceTransfer.vue'],
  pet: ['Pet.vue', 'companion.ts'],
  commander: ['Commander.vue', 'companion.ts'],
  'capture-region': ['CaptureRegion.vue'],
}
const ui = new URL('ui/src/', desktop)

function componentCalls(callee, file) {
  const content = read(file, ui)
  const script = file.endsWith('.vue')
    ? [...content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gu)].map(match => match[1]).join('\n')
    : content
  assert.ok(script, file)
  const source = ts.createSourceFile(file + '.ts', script, ts.ScriptTarget.Latest, true)
  const calls = []
  function keys(node) {
    if (!node || ts.isIdentifier(node) && node.text === 'undefined') return []
    if (ts.isConditionalExpression(node)) return [...new Set([...keys(node.whenTrue), ...keys(node.whenFalse)])]
    if (ts.isParenthesizedExpression(node)) return keys(node.expression)
    if (ts.isIdentifier(node)) {
      for (let scope = node.parent; scope; scope = scope.parent) {
        if (!ts.isBlock(scope)) continue
        for (const statement of scope.statements) {
          if (!ts.isVariableStatement(statement)) continue
          const binding = statement.declarationList.declarations.find(item => ts.isIdentifier(item.name) && item.name.text === node.text)
          if (binding?.initializer) return keys(binding.initializer)
        }
      }
    }
    assert.ok(ts.isObjectLiteralExpression(node), file + ': IPC arguments must use a fixed object shape')
    return node.properties.flatMap(property => {
      if (ts.isSpreadAssignment(property)) return keys(property.expression)
      assert.ok(property.name && ts.isIdentifier(property.name))
      return [property.name.text]
    })
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) {
      const [name, argument] = node.arguments
      if (file === 'Pet.vue' && callee === 'listen') {
        assert.equal(node.getText(source), 'listen(name, fn)')
        assert.match(script, /async function subscribe<T>\(name: string, fn: \(payload: T\) => void\)\s*\{\s*const stop = await listen\(name, fn\)/u)
      } else {
        assert.ok(name && ts.isStringLiteral(name), `${callee} uses a literal command or event name`)
        calls.push({ name: name.text, keys: callee === 'invoke' ? sorted(keys(argument)) : [] })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return calls
}

test('Vue calls only registered Tauri commands with matching argument names', () => {
  const nativeSignatures = new Map()
  for (const source of nativeSources) {
    const declarations = source.matchAll(/#\[tauri::command\]\s*(?:pub(?:\(crate\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)/gu)
    for (const [, name, parameters] of declarations) {
      assert.ok(!nativeSignatures.has(name), name)
      const argumentsFromWebview = [...parameters.matchAll(/(\w+)\s*:\s*(\w+(?:::\w+)*)/gu)]
        .filter(([, , type]) => !['AppHandle','WebviewWindow','State','tauri::State'].includes(type))
        .map(([, argument, type]) => argument.replace(/^_/u, '').replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase()) +
          (type === 'Option' ? '?' : ''))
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

  const files = [...new Set(Object.values(views).flat())]
  const calls = files.flatMap(file => componentCalls('invoke', file))
  assert.deepEqual(sorted(new Set(calls.map(call => call.name))), allCommands)
  for (const [name, expected] of Object.entries(commandArguments)) {
    assert.deepEqual(nativeSignatures.get(name), expected, name)
    // Keep optional arguments that the UI uses distinguishable from retired native inputs.
    const names = sorted(new Set(calls.filter(call => call.name === name).flatMap(call => call.keys)))
    assert.deepEqual(names, expected.filter(key => name !== 'pet_surface' || key !== 'hoverBar?')
      .map(key => key.replace(/\?$/u, '')), name)
  }
  for (const { name, keys } of calls) {
    const expected = commandArguments[name]
    const used = expected.filter(key => !key.endsWith('?') || keys.includes(key.slice(0, -1))).map(key => key.replace(/\?$/u, ''))
    assert.deepEqual(keys, used, name)
  }
  const events = sorted(new Set([
    ...files.flatMap(file => componentCalls('listen', file)),
    ...componentCalls('subscribe', 'Pet.vue'),
  ].map(call => call.name)))
  assert.deepEqual(events, ['clipboard-changed', 'companion-drop', 'desktop-enrollment-error', 'desktop-state', 'pet-prefs',
    'pet-status', 'update-available', 'update-check-result', 'update-progress'])
  const emitted = new Set([...nativeSources.join('\n').matchAll(/\.(?:emit\(|emit_to\("[^"]+",\s*)"([^"]+)"/gu)].map(match => match[1]))
  for (const event of events) assert.ok(emitted.has(event), event)
})

test('only the packaged windows receive their scoped local IPC permissions', () => {
  assert.deepEqual(config.app.windows.map(window => [window.label, window.url ?? 'index.html']), [
    ['main', 'index.html'], ['pet', 'index.html?view=pet'], ['commander', 'index.html?view=commander'],
  ])
  assert.match(screen, /WebviewWindowBuilder::new\(&app, "capture-region", WebviewUrl::App\("index\.html\?view=capture"\.into\(\)\)\)/u)
  assert.match(screen, /fn capture_screen\([^)]*\)[^{]*\{\s*if !matches!\(window\.label\(\), "main" \| "commander"\) \|\| !window\.is_visible\(\)\.unwrap_or\(false\) \|\| !window\.is_focused\(\)\.unwrap_or\(false\)\s*\{\s*return Err\("capture-focus"\.into\(\)\)/u)
  assert.equal(config.app.withGlobalTauri, true)
  const capDir = new URL('capabilities/', native)
  assert.deepEqual(sorted(readdirSync(capDir)), ['capture-region.json','commander.json','default.json','pet.json'])
  const allowedCommands = {
    main: [
      'app_version','autostart_enabled','capture_screen','check_update','commander_shortcut','desktop_state',
      'direct_configure','direct_open_received','direct_send','direct_send_text','direct_state','enroll','hide_window',
      'install_update','open_companion_window','pet_clear_skin','pet_load_skin','pet_prefs','pet_reset_position',
      'pet_save_skin','pet_set_passthrough','read_clipboard','set_autostart','set_clipboard_monitoring',
      'set_commander_shortcut','set_pet_prefs','sync_clipboard','unpair_device','write_clipboard',
      'pending_enrollment_link','retry_enrollment_link','take_update_check_result',
    ],
    pet: [
      // The existing ACL permits capture_screen, while the native caller guard denies the pet.
      'app_version','capture_screen','check_update','companion_discard_drop','companion_send_drop','direct_state',
      'hide_window','install_update','open_companion_window','pet_action','pet_clear_skin','pet_dock','pet_load_skin',
      'pet_prefs','pet_reset_position','pet_save_position','pet_save_skin','pet_set_passthrough','pet_start_drag',
      'pet_status','pet_surface','set_pet_prefs','pet_cancel_action',
    ],
    commander: [
      'app_version','capture_displays','capture_screen','desktop_state','direct_state','hide_window',
      'open_companion_window','pet_action','pet_status','pet_cancel_action',
    ],
    'capture-region': ['cancel_region','finish_region'],
  }
  const prefix = command => 'allow-' + command.replaceAll('_', '-')
  const core = ['core:event:allow-listen', 'core:event:allow-unlisten', 'core:window:allow-start-dragging']
  for (const [window, files] of Object.entries(views)) {
    const acl = json((window === 'main' ? 'default' : window) + '.json', capDir)
    assert.deepEqual(acl.windows, [window])
    assert.equal(acl.remote, undefined)
    assert.equal(acl.webviews, undefined)
    assert.notEqual(acl.local, false)
    const required = new Set(files.flatMap(file => componentCalls('invoke', file)).map(call => call.name))
    if (window === 'pet') assert.ok(!required.has('capture_screen'))
    const corePermissions = window === 'capture-region' ? [] : core
    const ceiling = new Set([...corePermissions, ...allowedCommands[window].map(prefix)])
    for (const permission of acl.permissions) assert.ok(ceiling.has(permission), window + ': ' + permission)
    for (const permission of [...corePermissions, ...[...required].map(prefix)]) {
      assert.ok(acl.permissions.includes(permission), window + ': ' + permission)
    }
  }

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
  assert.match(main, /fn submit_link\([\s\S]*?enrollment::decode_link\([\s\S]*?enrollment::enroll_bundle_locked\(/u)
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
  assert.match(transport, /Frame::Job\s*\{[^}]+\}\s*if\s+receipts_enabled\s*&&\s*expires_at\s*>\s*now_ms\(\)\s*&&\s*negotiated\.contains_key\(cap_name\(capability\)\)\s*=>\s*\{\s*enrollment\.with_generation\(generation, \|\| dispatch\.submit/u)
  assert.match(transport, /Frame::Cancel\s*\{[^}]+\}\s*if\s+expires_at\s*>\s*now_ms\(\)[\s\S]*?negotiated\.get\("cli.cancel"\)\s*==\s*Some\(&RiskTier::L2ConfirmRequired\)[\s\S]*?dispatch\.submit/u)
})

test('native startup wires tray lifecycle, OS credential storage and verified transports', () => {
  assert.match(main, /TrayIconBuilder::with_id\(/u)
  assert.match(main, /install_tray\(&handle\)/u)
  assert.match(main, /"open"\s*=>\s*open_window\(app\)/u)
  assert.match(main, /\.on_tray_icon_event\(\|tray, event\|\s*\{\s*if let TrayIconEvent::Click\s*\{\s*button: MouseButton::Left,\s*button_state: MouseButtonState::Up,\s*\.\.\s*\}\s*= event\s*\{\s*companion::toggle_pet\(tray\.app_handle\(\)\)/u)
  assert.match(main, /if matches!\(window\.label\(\), "main" \| "pet" \| "commander"\)\s*\{\s*if let WindowEvent::CloseRequested\s*\{ api, \.\. \}\s*= event\s*\{\s*api\.prevent_close\(\);\s*let _ = window\.hide\(\)/u)
  assert.match(main, /if window\.label\(\) == "capture-region"\s*\{\s*if let WindowEvent::CloseRequested\s*\{ api, \.\. \}\s*= event\s*\{\s*api\.prevent_close\(\);\s*screen::cancel_selection\(window\.app_handle\(\)\)/u)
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
  assert.match(transport, /enrollment::endpoint_for\(&identity\.hub, "\/ws\/devices\/v2", enrollment::allows_http\(identity\)\)/u)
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
