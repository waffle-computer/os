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

export interface FrameBacklog {
  /** Frames of the surface that the compositor has sent the page. */
  readonly received: readonly { commitSeq: number; bgr: readonly number[] }[]
  /** The most of them that were on the page at once, before it passed them on to the display. */
  readonly mostWaiting: number
  /** The window has got the title that its client gives it last. */
  readonly isDrawn: boolean
}

declare global {
  interface Window {
    frameBacklog: { report(): FrameBacklog; showTab(): void }
  }
}

/**
 * Counts the frames of one surface on the page. With `hides`, the page gets no more animation
 * frames once the first of them arrives, as if its tab were hidden, until `showTab`.
 */
export async function watchFrames(
  page: Page,
  surfaceId: number,
  lastTitle: string,
  hides: boolean,
): Promise<void> {
  await page.addInitScript(
    ({ types, surfaceId, lastTitle, hides }) => {
      const request = window.requestAnimationFrame.bind(window)
      const cancel = window.cancelAnimationFrame.bind(window)
      const postponed = new Map<number, FrameRequestCallback>()
      let isHidden = false
      let nextPostponed = -1
      window.requestAnimationFrame = (callback) => {
        if (!isHidden) {
          return request((time) => {
            if (isHidden) postponed.set(nextPostponed--, callback)
            else callback(time)
          })
        }
        const id = nextPostponed--
        postponed.set(id, callback)
        return id
      }
      window.cancelAnimationFrame = (id) => {
        if (!postponed.delete(id)) cancel(id)
      }

      const frames: ArrayBuffer[] = []
      const received: { commitSeq: number; bgr: number[] }[] = []
      let mostWaiting = 0
      let isDrawn = false
      window.frameBacklog = {
        report: () => ({ received, mostWaiting, isDrawn }),
        showTab: () => {
          isHidden = false
          for (const callback of postponed.values()) request(callback)
          postponed.clear()
        },
      }
      const NativeWorker = window.Worker
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', ({ data }) => {
            if (data?.type === types.title) isDrawn ||= data.snapshot.title === lastTitle
            const updates = data?.type === types.tree ? data.updates : [data?.payload]
            if (data?.type !== types.tree && data?.type !== types.commit) return
            for (const update of updates) {
              if (update.surfaceId !== surfaceId || !update.pixels) continue
              const bgr = Array.from(new Uint8Array(update.pixels, 0, 3))
              received.push({ commitSeq: update.commitSeq, bgr })
              frames.push(update.pixels)
              isHidden ||= hides && frames.length === 1
            }
            // A buffer that the page has passed on is empty.
            const waiting = frames.filter(({ byteLength }) => byteLength > 0).length
            mostWaiting = Math.max(mostWaiting, waiting)
          })
        }
      }
    },
    {
      types: {
        commit: WorkerOutType.SurfaceCommit,
        tree: WorkerOutType.SurfaceTreeCommit,
        title: WorkerOutType.ToplevelUpdated,
      },
      surfaceId,
      lastTitle,
      hides,
    },
  )
}
