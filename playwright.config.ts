import { defineConfig } from '@playwright/test'
import getPort from 'get-port'

const host = '127.0.0.1'
const port = process.env.PREVIEW_PORT ?? String(await getPort({ host }))
process.env.PREVIEW_PORT = port
const baseURL = `http://${host}:${port}`
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  workers: 2,
  use: { baseURL },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: {
    command: `bun run preview --host ${host} --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
  },
})
