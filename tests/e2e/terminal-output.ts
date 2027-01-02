import type { Page } from '@playwright/test'
import { current } from './workspace'

/** Keep the installed display and its checkpoint binding. Count only acknowledged writes. */
export async function watchOutput(page: Page, { text = true } = {}) {
  const session = await current(page)
  const tap = await session.evaluateHandle((s, capture) => {
    const display = s.output
    if (!display) throw new Error('No console display')
    const write = display.write
    const decoder = new TextDecoder()
    let raw = ''
    let count = 0
    display.write = async (bytes) => {
      const length = bytes.byteLength
      if (capture) raw += decoder.decode(bytes, { stream: true })
      await write.call(display, bytes)
      count += length
    }
    return {
      count: () => count,
      includes: (text: string) => raw.includes(text),
      take() {
        const text = raw
        raw = ''
        return text
      },
      restore() {
        display.write = write
      },
    }
  }, text)
  return {
    count: () => tap.evaluate((t) => t.count()),
    includes: (text: string) => tap.evaluate((t, seq) => t.includes(seq), text),
    take: () => tap.evaluate((t) => t.take()),
    [Symbol.asyncDispose]: async () => {
      await tap.evaluate((t) => t.restore())
      await tap.dispose()
    },
  }
}
