import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { eachBrowser } from './helpers/browser.ts'

// The fixture pages check real controls and the browser's own IndexedDB, and report in the page.
const fixtures = {
  '/regressions/': 'Passed: 4 cases; 46 assertions',
  '/mirror/': 'Passed: 4 cases; 18 assertions',
}

test('form controls and the IndexedDB adapter hold in real browsers', { timeout: 120_000 }, async (t) => {
  const server = spawn(process.execPath, ['test/fixtures/serve-form-browser.mjs'], {
    env: { ...process.env, FORM_TEST_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => server.kill())
  const [line] = await once(server.stdout.setEncoding('utf8'), 'data')
  const port = /port: (\d+)/.exec(String(line))?.[1]
  assert.ok(port, String(line))
  await eachBrowser(t, async (t, browser) => {
    // Neither page navigates, so one variant covers them.
    if (!browser.native) return
    for (const [path, expected] of Object.entries(fixtures))
      void t.test(path, async () => {
        const page = await browser.open()
        await page.goto(`http://127.0.0.1:${port}${path}`)
        await page.click('#run')
        await page.waitForFunction(() =>
          /^(Passed|Failed)/.test(document.querySelector('#result')!.textContent!),
        )
        assert.equal(await page.textContent('#result'), expected)
        await page.context().close()
      })
  })
})
