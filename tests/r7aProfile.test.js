import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const rust = new URL('../clients/desktop-tauri/src-tauri/src/', import.meta.url)
const read = name => readFileSync(new URL(name, rust), 'utf8')
const main = read('main.rs')
const profile = read('profile.rs')

test('profile state goes through the enrolled HTTPS device route and a bounded typed response', () => {
  assert.match(profile, /REPORT_PATH: &str = "\/device\/v2\/profiles\/report"/u)
  assert.match(profile, /Phase::Approved/u)
  assert.match(profile, /url\.scheme\(\) != "https"/u)
  assert.match(profile, /\.post\(url\)\.bearer_auth\(&identity\.token\)/u)
  assert.match(profile, /device_id, observation/u)
  assert.match(profile, /observation: Observation/u)
  assert.match(profile, /REPORT_LIMIT/u)
  assert.match(profile, /deny_unknown_fields\)\]\s+struct Intent\s*\{\s*provider: Provider,\s*version: String,\s*profile_id: String,\s*revision: u64,\s*\}/u)
})

test('automatic reports cannot apply an intent and local review rechecks it after confirmation', () => {
  assert.match(main, /spawn\(profile::supervise\(handle\.clone\(\)\)\)/u)
  assert.match(main, /"review-agy-profile" => \{\s*tauri::async_runtime::spawn\(profile::review\(app\.clone\(\)\)\)/u)
  const periodic = profile.slice(profile.indexOf('pub async fn supervise('), profile.indexOf('pub async fn review('))
  assert.match(periodic, /\.exchange\(&app\)\.await/u)
  assert.doesNotMatch(periodic, /review_local|\.apply\(/u)
  assert.match(profile, /windows::review_local\([\s\S]+latest\.intent\.as_ref\(\) != Some\(preview\.intent\(\)\)[\s\S]+preview\.apply\(\)/u)
  assert.match(profile, /MB_YESNO \| MB_DEFBUTTON2 \| MB_ICONWARNING\) != IDYES/u)
  assert.doesNotMatch(profile, /#\[tauri::command\]|Command::new|\.kill\(/u)
})

test('Windows confines changes to the sidecar and fails closed on uncertain observations', () => {
  assert.match(profile, /const PROFILE_DIR: &str = "agy-profile-v1"/u)
  assert.match(profile, /FILE_ATTRIBUTE_REPARSE_POINT/u)
  assert.match(profile, /info\.nNumberOfLinks != 1/u)
  assert.match(profile, /Process32FirstW/u)
  assert.match(profile, /if process\(\) != ProcessState::Idle/u)
  assert.match(profile, /create_new\(true\)/u)
  assert.match(profile, /sync_all\(\)/u)
  assert.match(profile, /SetFileInformationByHandle/u)
  assert.match(profile, /backup\.install\([^\n]+, false\)\?[\s\S]+self\.recheck\(process\)\?[\s\S]+config\.install\([\s\S]+receipt\.install\(/u)
  assert.match(profile, /config == receipt/u)
  assert.match(profile, /intent\.revision/u)
})
