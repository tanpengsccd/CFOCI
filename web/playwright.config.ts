import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:18098'
const explicitExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || ''

const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const useChromeChannel = !explicitExecutable && (process.platform !== 'darwin' || existsSync(MAC_CHROME_PATH))

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: {
    timeout: 10_000
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  projects: [
    {
      name: 'smoke',
      testMatch: /smoke\.spec\.ts/
    },
    {
      name: 'geometry',
      testMatch: /geometry-all-routes\.spec\.ts/,
      dependencies: ['smoke']
    }
  ],
  use: {
    baseURL,
    browserName: 'chromium',
    headless: true,
    ...(explicitExecutable
      ? { launchOptions: { executablePath: explicitExecutable } }
      : useChromeChannel
        ? { channel: 'chrome' as const }
        : {}),
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  }
})
