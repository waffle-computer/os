import { availableParallelism } from 'node:os'
import { defineConfig, type Project } from '@playwright/test'
import getPort from 'get-port'
import {
  E2eGpuMode,
  HARDWARE_GPU_PROJECT,
  HARDWARE_GPU_TAG,
  hardwareWebGpuArgs,
} from './tests/e2e/gpu-mode'

const Browser = {
  Chromium: 'chromium',
  Firefox: 'firefox',
  WebKit: 'webkit',
} as const

const CI_DEFAULT_WORKERS = 4
const CI_FIREFOX_WORKERS = 3
const LOCAL_MIN_WORKERS = 2
const LOCAL_MAX_WORKERS = 10

function resolveWorkers(): number {
  const override = Number.parseInt(process.env.PW_WORKERS ?? '', 10)
  if (Number.isInteger(override) && override > 0) return override
  if (process.env.CI) {
    return process.env.BROWSER === Browser.Firefox ? CI_FIREFOX_WORKERS : CI_DEFAULT_WORKERS
  }
  const scaled = Math.floor(availableParallelism() / 2)
  return Math.max(LOCAL_MIN_WORKERS, Math.min(LOCAL_MAX_WORKERS, scaled))
}

const host = '127.0.0.1'
const port = process.env.PREVIEW_PORT ?? String(await getPort({ host }))
process.env.PREVIEW_PORT = port
const baseURL = `http://${host}:${port}`
const hardwareTag = new RegExp(HARDWARE_GPU_TAG)

// `WAFFLE_E2E_GPU=hardware` runs only the hardware-adapter specs on a real GPU.
const projects: Project[] =
  process.env.WAFFLE_E2E_GPU === E2eGpuMode.Hardware
    ? [
        {
          name: HARDWARE_GPU_PROJECT,
          grep: hardwareTag,
          use: {
            browserName: Browser.Chromium,
            launchOptions: { args: hardwareWebGpuArgs(process.platform).slice() },
          },
        },
      ]
    : [
        { name: Browser.Chromium, grepInvert: hardwareTag, use: { browserName: Browser.Chromium } },
        { name: Browser.Firefox, grepInvert: hardwareTag, use: { browserName: Browser.Firefox } },
        { name: Browser.WebKit, grepInvert: hardwareTag, use: { browserName: Browser.WebKit } },
      ]

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/update-setup.ts',
  fullyParallel: true,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  workers: resolveWorkers(),
  // The dot reporter never names a failure when a run is cut short, so CI prints each result.
  reporter: process.env.CI ? [['line'], ['github']] : 'list',
  use: { baseURL },
  projects,
  webServer: {
    command: `bun run preview --host ${host} --port ${port} --strictPort --bypass-lock --config tests/e2e/preview.config.ts`,
    url: baseURL,
    reuseExistingServer: false,
  },
})
