import { execFileSync } from 'node:child_process'

import { defineConfig, devices } from '@playwright/test'

/**
 * Real Chrome, not Playwright's bundled Chromium.
 *
 * Proprietary codec support is a property of the binary: Chromium reports hevc unsupported at every level
 * where real Chrome reports it supported, so a suite running on Chromium silently cannot test the hevc
 * paths at all. Resolved from PATH rather than pinned, because Playwright's `channel: 'chrome'` only looks
 * in distro locations and finds nothing on NixOS.
 */
const findChrome = () => {
  if (process.env.LIBAV_CHROME_PATH) return process.env.LIBAV_CHROME_PATH
  for (const binary of ['google-chrome-stable', 'google-chrome', 'chromium']) {
    try {
      const path = execFileSync('sh', ['-c', `command -v ${binary}`], { encoding: 'utf8' }).trim()
      if (path) return path
    } catch {}
  }
  return undefined
}

const executablePath = findChrome()

const port = process.env.LIBAV_TEST_PORT ?? '4599'

// `--mute-audio` is output only, so it cannot change a result
const chrome = {
  ...devices['Desktop Chrome'],
  ...(executablePath ? {} : { channel: 'chrome' }),
  launchOptions: { executablePath, args: ['--mute-audio'] },
}

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.mjs',
  globalSetup: './scripts/fixtures.mjs',
  fullyParallel: true,
  workers: process.env.CI ? 4 : 2,
  timeout: 120_000,
  reporter: process.env.CI ? 'list' : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `node tests/server.mjs ${port}`,
    url: `http://127.0.0.1:${port}/build/index.js`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
  /**
   * `make` emits an Asyncify build and a JSPI one, and the worker picks between them on WebAssembly.Suspending.
   * Chrome has JSPI, and every Safari and iOS user gets the other one. Both are the same source and differ in how
   * they wait for a read and how they throw, so the tests about that, tagged `@both`, run a second time: `no-jspi`
   * loads the harness with `?nojspi=1`, which defaults every remuxer to the shim worker that blanks the constructor
   * before the worker module evaluates.
   */
  projects: [
    {
      name: 'chrome',
      use: chrome,
    },
    {
      name: 'no-jspi',
      use: chrome,
      grep: /@both/,
    },
  ],
})
