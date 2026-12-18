import type { Page } from '@playwright/test'
import { WorkerOutType } from '../../src/compositor/worker-protocol'

/** The display worker's answer once it shows a revision. */
const REVISION_LATCHED = 'revision-latched'

declare global {
  interface Window {
    /** Set once `closeBeforeLatchAnswer` has delivered both messages. */
    latchAnsweredAfterClose: boolean
  }
}

/**
 * Makes the page hear that a window closed after it told the display to show the window's
 * revision, and before it hears that the display did. The two messages come from different
 * workers, so the browser may deliver them in either order; this pins the rarer one.
 */
export async function closeBeforeLatchAnswer(page: Page): Promise<void> {
  await page.addInitScript(
    ({ closed, latched }) => {
      window.latchAnsweredAfterClose = false
      let compositor: EventTarget | null = null
      const fromCompositor: (() => void)[] = []
      const fromDisplay: (() => void)[] = []
      let delivering = false
      const deliverAll = () => {
        delivering = true
        const deliver = fromCompositor.shift() ?? fromDisplay.shift()
        deliver?.()
        window.latchAnsweredAfterClose = !deliver
        if (deliver) setTimeout(deliverAll)
      }
      const NativeWorker = window.Worker
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', (event) => {
            // A message handed on below is not trusted, and passes.
            if (!event.isTrusted || window.latchAnsweredAfterClose) return
            const { type } = event.data ?? {}
            if (type === closed) compositor = event.currentTarget
            if (type !== latched && compositor !== event.currentTarget) return
            event.stopImmediatePropagation()
            const held = type === latched ? fromDisplay : fromCompositor
            held.push(() => this.dispatchEvent(new MessageEvent('message', { data: event.data })))
            if (!delivering && fromCompositor.length > 0 && fromDisplay.length > 0) deliverAll()
          })
        }
      }
    },
    { closed: WorkerOutType.ToplevelUnmapped, latched: REVISION_LATCHED },
  )
}
