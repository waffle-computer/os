import type { Page } from '@playwright/test'

/** Takes every memory the browser still allows and reports how many that was. */
const TAKE_ALL = `
  const taken = []
  try {
    for (;;) taken.push(new WebAssembly.Memory({ initial: 1 }))
  } catch {
    postMessage(taken.length)
  }
`

/**
 * How many more WebAssembly memories Chromium lets the page and its Workers make. It counts in a
 * Worker, whose memories are all free again once it stops, after collecting the page's garbage.
 * A shell that starts meanwhile finds none, so only call this while every shell is at its prompt.
 */
export async function freeMemories(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('HeapProfiler.collectGarbage')
  await cdp.detach()
  return page.evaluate(async (source) => {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const worker = new Worker(url)
    try {
      return await new Promise<number>((resolve, reject) => {
        worker.onmessage = (event) => resolve(Number(event.data))
        worker.onerror = reject
      })
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  }, TAKE_ALL)
}
