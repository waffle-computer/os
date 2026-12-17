import type { Page } from '@playwright/test'
import { WorkerOutType } from '../../src/compositor/worker-protocol'

/** Messages between the page and the runtime's display worker. */
const DisplayMessage = {
  ShmPresent: 'shm-present',
  RevisionLatched: 'revision-latched',
} as const

interface FrameCounts {
  /** Frames of the subsurface that reached the page. */
  readonly received: number
  /** Frames the page passed on to the display on their own, outside a revision. */
  readonly presented: number
}

interface PageProbe {
  latchedAfterClose: boolean
  readonly counts: FrameCounts
  resumeFrames: () => void
}

declare global {
  interface Window {
    waylandProbe: PageProbe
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
      const probe = { latchedAfterClose: false } as PageProbe
      window.waylandProbe = probe
      let compositor: EventTarget | null = null
      const fromCompositor: (() => void)[] = []
      const fromDisplay: (() => void)[] = []
      let delivering = false
      const deliverAll = () => {
        delivering = true
        const deliver = fromCompositor.shift() ?? fromDisplay.shift()
        deliver?.()
        probe.latchedAfterClose = !deliver
        if (deliver) setTimeout(deliverAll)
      }
      const NativeWorker = window.Worker
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', (event) => {
            // A message handed on below is not trusted, and passes.
            if (!event.isTrusted || probe.latchedAfterClose) return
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
    { closed: WorkerOutType.ToplevelUnmapped, latched: DisplayMessage.RevisionLatched },
  )
}

/**
 * Stops the page's animation frames, as a hidden tab does, from the moment a window's first
 * revision reaches it, and counts frames from then on.
 */
export async function stopFramesAtFirstRevision(page: Page, surfaceId: number): Promise<void> {
  await page.addInitScript(
    ({ tree, commit, present, counted }) => {
      const nativeRequest = window.requestAnimationFrame.bind(window)
      const waiting = new Map<number, FrameRequestCallback>()
      const counts = { received: 0, presented: 0 }
      let counting = false
      let stopped = false
      let nextId = 1
      const schedule = (id: number) =>
        nativeRequest((time) => {
          const callback = waiting.get(id)
          if (stopped || !callback) return
          waiting.delete(id)
          callback(time)
        })
      window.requestAnimationFrame = (callback) => {
        const id = nextId++
        waiting.set(id, callback)
        if (!stopped) schedule(id)
        return id
      }
      window.cancelAnimationFrame = (id) => {
        waiting.delete(id)
      }
      window.waylandProbe = {
        latchedAfterClose: false,
        counts,
        resumeFrames: () => {
          stopped = false
          for (const id of waiting.keys()) schedule(id)
        },
      }
      const NativeWorker = window.Worker
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          const send = this.postMessage.bind(this)
          this.postMessage = (
            message: { readonly type?: unknown },
            transfer?: Transferable[] | StructuredSerializeOptions,
          ) => {
            if (counting && message.type === present) counts.presented++
            send(message, transfer as StructuredSerializeOptions)
          }
          this.addEventListener('message', ({ data }) => {
            if (data?.type === tree) {
              counting = true
              stopped = true
            }
            if (data?.type === commit && data.payload.surfaceId === counted && data.payload.pixels)
              counts.received++
          })
        }
      }
    },
    {
      tree: WorkerOutType.SurfaceTreeCommit,
      commit: WorkerOutType.SurfaceCommit,
      present: DisplayMessage.ShmPresent,
      counted: surfaceId,
    },
  )
}
