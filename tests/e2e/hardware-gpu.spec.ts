import { expect, type Page } from '@playwright/test'
import { HARDWARE_GPU_TAG } from './gpu-mode'
import { open, test } from './workspace'

const SOFTWARE_VENDORS = ['google', 'swiftshader', 'mesa/llvmpipe', 'apple-software']

interface AdapterReport {
  readonly vendor: string
  readonly architecture: string
  readonly device: string
  readonly description: string
  readonly isFallbackAdapter: boolean
  readonly features: readonly string[]
  readonly limits: Readonly<Record<string, number>>
}

const LIMIT_KEYS = [
  'maxBufferSize',
  'maxStorageBufferBindingSize',
  'maxTextureDimension2D',
  'maxComputeWorkgroupStorageSize',
  'maxColorAttachments',
  'maxBindGroups',
] as const

/** Requests a high-performance adapter in the page and, with the same function, in a Worker. */
function adapterReports(page: Page) {
  return page.evaluate(async (limitKeys) => {
    async function describe(keys: readonly string[]): Promise<AdapterReport | null> {
      const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
      if (!adapter) return null
      const limits: Record<string, number> = {}
      for (const key of keys) limits[key] = Number(adapter.limits[key as keyof GPUSupportedLimits])
      return {
        vendor: adapter.info.vendor,
        architecture: adapter.info.architecture,
        device: adapter.info.device,
        description: adapter.info.description,
        isFallbackAdapter: adapter.info.isFallbackAdapter === true,
        features: Array.from(adapter.features).sort(),
        limits,
      }
    }
    const source = `${describe.toString()}
onmessage = async (event) => postMessage(await describe(event.data))`
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const worker = new Worker(url)
    try {
      const inWorker = await new Promise<AdapterReport | null>((resolve) => {
        worker.onmessage = (event) => resolve(event.data as AdapterReport | null)
        worker.onerror = () => resolve(null)
        worker.postMessage(limitKeys)
      })
      return { page: await describe(limitKeys), worker: inWorker }
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  }, LIMIT_KEYS)
}

function expectHardware(report: AdapterReport | null) {
  expect(report, 'no WebGPU adapter').not.toBeNull()
  expect(report!.isFallbackAdapter).toBe(false)
  expect(SOFTWARE_VENDORS).not.toContain(report!.vendor.toLowerCase())
}

test(
  'real WebGPU adapter backs the page and display Workers',
  { tag: HARDWARE_GPU_TAG },
  async ({ page }, testInfo) => {
    await open(page)
    const reports = await adapterReports(page)
    await testInfo.attach('webgpu-adapter.json', {
      body: JSON.stringify(reports, null, 2),
      contentType: 'application/json',
    })
    console.log(
      `[hardware-gpu] page ${reports.page?.vendor}/${reports.page?.architecture} ` +
        `worker ${reports.worker?.vendor}/${reports.worker?.architecture} ` +
        `maxBufferSize ${reports.page?.limits.maxBufferSize}`,
    )
    expectHardware(reports.page)
    expectHardware(reports.worker)
  },
)
