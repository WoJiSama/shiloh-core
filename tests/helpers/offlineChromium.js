import assert from 'node:assert/strict'
import puppeteer from 'puppeteer'

// Only for synthetic, offline, test-owned HTML. Linux CI must exercise the
// real sandbox. Never change the arguments selected by the production renderer.
export function launchOfflineFixture(options) {
  assert.ok(options.headless)
  assert.ok(!options.args?.some(arg => /^--(?:no-sandbox|disable-setuid-sandbox)(?:=|$)/.test(arg)))
  if (process.platform !== 'win32' || process.env.CI || process.env.SHILOH_TEST_ISOLATED_WINDOWS !== '1') {
    return puppeteer.launch(options)
  }
  return puppeteer.launch({
    ...options,
    // Chrome crash handlers can inherit the test worker's pipes on Windows and
    // keep the worker alive after Browser.close(). Use a private CDP pipe and
    // disable crash reporting only for the local synthetic fixtures.
    pipe: true,
    args: [...options.args ?? [], '--no-sandbox', '--disable-background-networking', '--disable-dev-shm-usage',
      '--disable-crashpad-for-testing', '--disable-breakpad', '--disable-crash-reporter', '--disable-gpu',
      '--disable-extensions', '--disable-sync', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND'],
  })
}
