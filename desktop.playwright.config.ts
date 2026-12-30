import { defineConfig } from '@playwright/test'
import getPort from 'get-port'

const host = '127.0.0.1'
const port = process.env.DESKTOP_PREVIEW_PORT ?? String(await getPort({ host }))
process.env.DESKTOP_PREVIEW_PORT = port
const baseURL = process.env.DESKTOP_URL ?? 'http://' + host + ':' + port
const development = process.env.DESKTOP_DEV === '1'

export default defineConfig({
  testDir: 'tests/desktop',
  testMatch: development ? '**/*.dev.ts' : '**/*.spec.ts',
  timeout: 60000,
  expect: { timeout: 15000 },
  workers: 1,
  use: {
    baseURL,
    reducedMotion: 'reduce',
    // With a screen recording the WebKit tests took about 15 percent longer, without it about 3.
    trace: { mode: 'retain-on-failure', screenshots: false },
  },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: process.env.DESKTOP_URL
    ? undefined
    : {
        command: development
          ? `bun run desktop:dev --host ${host} --port ${port} --strictPort`
          : 'bun run desktop:serve',
        // The port keeps the logs of runs side by side apart. Vite's server writes none.
        env: { PORT: port, HOST: host, REQUEST_LOG: `test-results/desktop-server-${port}.log` },
        url: baseURL,
        reuseExistingServer: false,
      },
})
