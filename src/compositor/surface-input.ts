import { hitTestSurfaces, IDENTITY_AFFINE } from '../wm'
import {
  eventMicroseconds,
  type PointerLockController,
  type PointerLockElement,
} from './pointer-lock'
import type { Rect } from './ports'
import { WlPointerAxis, WlPointerAxisSource, WlPointerButtonState } from './protocol/enums'
import { WorkerInType, type WorkerInMessage } from './worker-protocol'

const BrowserButton = {
  Primary: 0,
  Auxiliary: 1,
  Secondary: 2,
  Back: 3,
  Forward: 4,
} as const

const LinuxButton = {
  Left: 0x110,
  Right: 0x111,
  Middle: 0x112,
  Side: 0x113,
  Extra: 0x114,
} as const

const WHEEL_LINE_PX = 16
const WHEEL_PAGE_PX = 120

function mapPointerButton(button: number): number | null {
  switch (button) {
    case BrowserButton.Primary:
      return LinuxButton.Left
    case BrowserButton.Auxiliary:
      return LinuxButton.Middle
    case BrowserButton.Secondary:
      return LinuxButton.Right
    case BrowserButton.Back:
      return LinuxButton.Side
    case BrowserButton.Forward:
      return LinuxButton.Extra
    default:
      return null
  }
}

function normalizeWheelDelta(delta: number, deltaMode: number): number {
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) return delta * WHEEL_LINE_PX
  if (deltaMode === WheelEvent.DOM_DELTA_PAGE) return delta * WHEEL_PAGE_PX
  return delta
}

/** The mounted surface fields input routing reads; sizes and regions change on commit. */
export interface SurfaceInputTarget {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly canvas: HTMLCanvasElement
  readonly logicalWidth: number
  readonly logicalHeight: number
  readonly inputRegion: readonly Rect[] | null
}

/**
 * Routes page pointer, touch and wheel events on surface canvases to the compositor worker.
 *
 * Pointer focus follows real pointer positions around Pointer Lock. Engines report boundary
 * events while a lock is acquired (Chromium hit-tests a stale position and fires
 * `pointerleave`), so a leave from a canvas with a pending or held lock is held back. It is
 * sent once a real move, another surface's enter, or the end of the lock attempt or lock
 * shows the pointer outside the surface.
 */
export class SurfaceInput {
  readonly #doc: Pick<Document, 'pointerLockElement'>
  readonly #pointerLock: PointerLockController
  readonly #post: (message: WorkerInMessage) => void
  /** Per canvas: sends the leave if the last real pointer position is outside the surface. */
  readonly #settlers = new Map<PointerLockElement, () => void>()
  /** Canvases whose `pointerleave` arrived while a lock on them was pending or held. */
  readonly #deferredLeaves = new Set<PointerLockElement>()
  /** Last client position of a real, unlocked pointer move, press or surface enter. */
  #pointerClient: { readonly x: number; readonly y: number } | null = null

  constructor(
    doc: Document,
    pointerLock: PointerLockController,
    post: (message: WorkerInMessage) => void,
    signal: AbortSignal,
  ) {
    this.#doc = doc
    this.#pointerLock = pointerLock
    this.#post = post
    const note = (event: PointerEvent) => this.#note(event)
    const capture = { capture: true, signal }
    doc.addEventListener('pointermove', note, capture)
    doc.addEventListener('pointerdown', note, capture)
  }

  /**
   * Resolves pointer focus on `element` when a lock attempt or lock on it ends, before the
   * outcome reaches the worker: a pointer found outside leaves first, so the worker never
   * sends `locked` to a surface without pointer focus.
   */
  settlePointer(element: PointerLockElement): void {
    this.#settlers.get(element)?.()
  }

  unbind(canvas: HTMLCanvasElement): void {
    this.#settlers.delete(canvas)
    this.#deferredLeaves.delete(canvas)
  }

  bind(mounted: SurfaceInputTarget): void {
    const { canvas, connectionGen, surfaceId } = mounted
    const coords = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect()
      const localX = clientX - rect.left
      const localY = clientY - rect.top
      const hit = hitTestSurfaces(
        [
          {
            id: mounted.key,
            width: mounted.logicalWidth,
            height: mounted.logicalHeight,
            transform: IDENTITY_AFFINE,
            inputRegion: mounted.inputRegion,
          },
        ],
        localX,
        localY,
      )
      return hit ? { x: hit.localX, y: hit.localY } : null
    }

    let lastPos = { x: 0, y: 0 }
    // Engines may fire pointerleave when a Pointer Lock ends without a matching pointerenter
    // on the next press, so motion and buttons re-enter the surface when needed.
    let entered = false
    const enter = (pos: { x: number; y: number }) => {
      entered = true
      lastPos = pos
      this.#post({
        type: WorkerInType.PointerEnter,
        connectionGen,
        surfaceId,
        x: pos.x,
        y: pos.y,
      })
    }
    // A locked pointer keeps its client position, so only the deltas carry movement, and
    // presses land where the lock began even if the canvas moved underneath.
    const pointerPos = (event: PointerEvent) =>
      this.#pointerLock.isLockedTo(canvas) ? lastPos : coords(event.clientX, event.clientY)
    const leave = () => {
      entered = false
      this.#post({ type: WorkerInType.PointerLeave, connectionGen, surfaceId })
    }
    const settle = () => {
      this.#deferredLeaves.delete(canvas)
      const at = this.#pointerClient
      if (!entered || (at && coords(at.x, at.y))) return
      leave()
    }
    this.#settlers.set(canvas, settle)
    canvas.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return
      this.#deferredLeaves.delete(canvas)
      // Boundary events precede the move's `pointermove`, so a surface's held-back leave
      // resolves here, before this surface takes the pointer.
      this.#note(event)
      const pos = coords(event.clientX, event.clientY)
      if (pos && !entered) enter(pos)
    })
    canvas.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') {
        const pos = coords(event.clientX, event.clientY)
        if (!pos) return
        this.#post({
          type: WorkerInType.TouchMotion,
          connectionGen,
          timeMs: Math.round(event.timeStamp),
          touchId: event.pointerId,
          x: pos.x,
          y: pos.y,
        })
        return
      }
      const pos = pointerPos(event)
      if (!pos) return
      if (!entered) enter(pos)
      lastPos = pos
      this.#post({
        type: WorkerInType.PointerMotion,
        connectionGen,
        timeMs: Math.round(event.timeStamp),
        x: pos.x,
        y: pos.y,
        relative: {
          utimeUs: eventMicroseconds(event.timeStamp),
          dx: event.movementX,
          dy: event.movementY,
        },
      })
    })
    const sendButton = (event: PointerEvent, state: number) => {
      const button = mapPointerButton(event.button)
      if (button === null) return
      this.#post({
        type: WorkerInType.PointerButton,
        connectionGen,
        timeMs: Math.round(event.timeStamp),
        button,
        state,
      })
    }
    canvas.addEventListener('pointerdown', (event) => {
      const pos =
        event.pointerType === 'touch' ? coords(event.clientX, event.clientY) : pointerPos(event)
      if (!pos) return
      if (event.pointerType === 'touch') {
        this.#post({
          type: WorkerInType.TouchDown,
          connectionGen,
          timeMs: Math.round(event.timeStamp),
          surfaceId,
          touchId: event.pointerId,
          x: pos.x,
          y: pos.y,
        })
        return
      }
      if (!entered) enter(pos)
      sendButton(event, WlPointerButtonState.Pressed)
    })
    canvas.addEventListener('pointerup', (event) => {
      if (event.pointerType === 'touch') {
        this.#post({
          type: WorkerInType.TouchUp,
          connectionGen,
          timeMs: Math.round(event.timeStamp),
          touchId: event.pointerId,
        })
        return
      }
      sendButton(event, WlPointerButtonState.Released)
    })
    canvas.addEventListener('pointercancel', (event) => {
      if (event.pointerType !== 'touch') return
      this.#post({ type: WorkerInType.TouchCancel, connectionGen })
    })
    canvas.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'touch') return
      if (!this.#pointerLock.isLockPendingOrHeld(canvas)) {
        leave()
        return
      }
      // Wait for a real move, another surface's enter or the lock's outcome to confirm it.
      this.#deferredLeaves.add(canvas)
    })
    canvas.addEventListener(
      'wheel',
      (event) => {
        const timeMs = Math.round(event.timeStamp)
        const dx = normalizeWheelDelta(event.deltaX, event.deltaMode)
        const dy = normalizeWheelDelta(event.deltaY, event.deltaMode)
        if (dy !== 0) {
          this.#post({
            type: WorkerInType.PointerAxis,
            connectionGen,
            timeMs,
            axis: WlPointerAxis.VerticalScroll,
            value: dy,
            discrete: Math.sign(dy),
            source: WlPointerAxisSource.Wheel,
          })
        }
        if (dx !== 0) {
          this.#post({
            type: WorkerInType.PointerAxis,
            connectionGen,
            timeMs,
            axis: WlPointerAxis.HorizontalScroll,
            value: dx,
            discrete: Math.sign(dx),
            source: WlPointerAxisSource.Wheel,
          })
        }
      },
      { passive: true },
    )
  }

  #note(event: PointerEvent): void {
    if (event.pointerType === 'touch' || this.#doc.pointerLockElement) return
    this.#pointerClient = { x: event.clientX, y: event.clientY }
    for (const element of this.#deferredLeaves) this.#settlers.get(element)?.()
  }
}
