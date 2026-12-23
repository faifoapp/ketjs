import { existsSync } from 'node:fs'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { chromium, firefox, webkit } from 'playwright-core'
import type { Browser, Page } from 'playwright-core'

const engines = { chromium, firefox, webkit }
type Engine = keyof typeof engines

// CI names the engines it installed, so a missing one fails there. A local run uses what it finds.
const required = (process.env.KETJS_BROWSERS ?? '').split(',').filter(Boolean)

// On macOS, Firefox refuses to start when it cannot create its folder in the user's Library.
const firefoxEnvironment = async () => {
  if (process.platform !== 'darwin') return process.env
  const home = await mkdtemp(join(tmpdir(), 'ket-firefox-'))
  await mkdir(join(home, 'Library', 'Application Support'), { recursive: true })
  return { ...process.env, CFFIXED_USER_HOME: home }
}

const launch = async (name: Engine): Promise<Browser | undefined> => {
  const engine = engines[name]
  if (required.includes(name) || existsSync(engine.executablePath()))
    return engine.launch(name === 'firefox' ? { env: await firefoxEnvironment() } : {})
  return name === 'chromium' ? engine.launch({ channel: 'chrome' }).catch(() => undefined) : undefined
}

export type BrowserCase = { engine: Engine; native: boolean; open(): Promise<Page> }

/**
 * Run a suite in every real engine available, with the browser's own Navigation API and without it.
 * Engines and variants run side by side, and two cases at a time in each. A case opens its own
 * context, so cases share nothing.
 */
export async function eachBrowser(
  t: TestContext,
  suite: (t: TestContext, browser: BrowserCase) => Promise<void>,
) {
  const names = (Object.keys(engines) as Engine[]).filter(
    (name) => !required.length || required.includes(name),
  )
  await Promise.all(
    names.map((name) =>
      t.test(name, async (t) => {
        const browser = await launch(name)
        if (!browser) return t.skip(`${name} is not installed: npx playwright-core install ${name}`)
        try {
          await Promise.all(
            [true, false].map((native) =>
              t.test(native ? 'as shipped' : 'without the Navigation API', (t) =>
                suite(t, {
                  engine: name,
                  native,
                  async open() {
                    const context = await browser.newContext()
                    context.setDefaultTimeout(10_000)
                    if (!native)
                      await context.addInitScript(() =>
                        Object.defineProperty(window, 'navigation', { value: undefined, configurable: true }),
                      )
                    return context.newPage()
                  },
                }),
              ),
            ),
          )
        } finally {
          await browser.close()
        }
      }),
    ),
  )
}
