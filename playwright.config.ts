import { defineConfig, type Project } from '@playwright/test'
import getPort from 'get-port'
import {
  E2eGpuMode,
  HARDWARE_GPU_PROJECT,
  HARDWARE_GPU_TAG,
  hardwareWebGpuArgs,
} from './tests/e2e/gpu-mode'

const host = '127.0.0.1'
const port = process.env.PREVIEW_PORT ?? String(await getPort({ host }))
process.env.PREVIEW_PORT = port
const baseURL = `http://${host}:${port}`
const hardwareTag = new RegExp(HARDWARE_GPU_TAG)
/**
 * Firefox clicks only when a touch lifts within 300 ms. A page that stalls between the two events
 * of a `tap()` would hold it for longer, and the tap would do nothing.
 */
const MAX_TAP_MS = 60_000

// `WAFFLE_E2E_GPU=hardware` runs only the hardware-adapter specs on a real GPU.
const projects: Project[] =
  process.env.WAFFLE_E2E_GPU === E2eGpuMode.Hardware
    ? [
        {
          name: HARDWARE_GPU_PROJECT,
          grep: hardwareTag,
          use: {
            browserName: 'chromium',
            launchOptions: { args: hardwareWebGpuArgs(process.platform).slice() },
          },
        },
      ]
    : [
        { name: 'chromium', grepInvert: hardwareTag, use: { browserName: 'chromium' } },
        {
          name: 'firefox',
          grepInvert: hardwareTag,
          use: {
            browserName: 'firefox',
            launchOptions: { firefoxUserPrefs: { 'apz.max_tap_time': MAX_TAP_MS } },
          },
        },
        { name: 'webkit', grepInvert: hardwareTag, use: { browserName: 'webkit' } },
      ]

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  // Each Firefox test runs several OS worker threads; a third worker overloads a 4-vCPU CI runner.
  workers: 2,
  // The dot reporter never names a failure when a run is cut short, so CI prints each result.
  reporter: process.env.CI ? [['line'], ['github']] : 'list',
  use: { baseURL },
  projects,
  webServer: {
    command: `bun run preview --host ${host} --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
  },
})
