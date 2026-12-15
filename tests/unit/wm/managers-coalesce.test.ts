import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  createFloatingWindowManager,
  LayoutConst,
  WindowKind,
  WindowStateFlag,
  WindowTree,
  type WindowStateFlagValue,
} from '../../../src/wm'
import { FakeDocument, FakeEvent } from './fake-dom'

type WindowListener = (event: FakeEvent) => void

interface FakeWindowHarness {
  readonly dispatch: (event: FakeEvent) => void
  readonly flushRaf: () => number
  readonly pendingRafCount: () => number
  readonly cancelledIds: number[]
  readonly listenerCount: (type: string) => number
}

function createFakeWindow(): FakeWindowHarness & {
  addEventListener: (type: string, fn: WindowListener, options?: { signal?: AbortSignal }) => void
  removeEventListener: (type: string, fn: WindowListener) => void
  requestAnimationFrame: (cb: () => void) => number
  cancelAnimationFrame: (id: number) => void
} {
  const listeners = new Map<string, Set<WindowListener>>()
  const rafQueue = new Map<number, () => void>()
  const cancelledIds: number[] = []
  let nextRafId = 1

  const removeEventListener = (type: string, fn: WindowListener) => {
    listeners.get(type)?.delete(fn)
  }

  return {
    addEventListener(type, fn, options) {
      if (options?.signal?.aborted) return
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
      options?.signal?.addEventListener('abort', () => removeEventListener(type, fn), {
        once: true,
      })
    },
    removeEventListener,
    requestAnimationFrame(cb) {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id) {
      if (rafQueue.delete(id)) cancelledIds.push(id)
    },
    dispatch(event) {
      for (const fn of Array.from(listeners.get(event.type) ?? [])) {
        fn(event)
      }
    },
    flushRaf() {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) cb()
      return entries.length
    },
    pendingRafCount: () => rafQueue.size,
    cancelledIds,
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
  }
}

interface ConfigureCall {
  readonly id: string
  readonly width: number
  readonly height: number
  readonly states: readonly WindowStateFlagValue[]
}

function createWmHarness() {
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  const configures: ConfigureCall[] = []
  let layoutReports = 0

  const tree = new WindowTree<HTMLElement>(
    {
      onConfigure: (id, width, height, states) => {
        configures.push({ id, width, height, states: states.slice() })
      },
      onLayoutReported: () => {
        layoutReports++
      },
    },
    { width: 1280, height: 720 },
  )
  tree.swapManager(createFloatingWindowManager(), root as unknown as HTMLElement)
  tree.addWindow({
    id: 'wl-1',
    kind: WindowKind.Wayland,
    title: 'demo',
    mount: doc.createElement('div') as unknown as HTMLElement,
    preferredWidth: 400,
    preferredHeight: 300,
    focus: true,
  })
  configures.length = 0
  layoutReports = 0

  const frame = root.findFirst((el) => el.dataset.windowId === 'wl-1')!
  const bar = frame.findFirst((el) => el.classList.contains('wos-win-bar'))!
  const seHandle = frame.findFirst((el) => el.classList.contains('wos-resize-se'))!

  return {
    tree,
    frame,
    bar,
    seHandle,
    configures,
    layoutReports: () => layoutReports,
  }
}

function dispatchPointerBurst(
  fakeWin: FakeWindowHarness,
  startX: number,
  startY: number,
  count: number,
  stepX: number,
  stepY: number,
): void {
  for (let i = 1; i <= count; i++) {
    fakeWin.dispatch(
      new FakeEvent('pointermove', { clientX: startX + i * stepX, clientY: startY + i * stepY }),
    )
  }
}

function expectSessionCleanedUp(fakeWin: FakeWindowHarness): void {
  expect(fakeWin.pendingRafCount()).toBe(0)
  expect(fakeWin.cancelledIds.length).toBe(1)
  expect(fakeWin.listenerCount('pointermove')).toBe(0)
  expect(fakeWin.listenerCount('pointerup')).toBe(0)
  expect(fakeWin.listenerCount('pointercancel')).toBe(0)
}

describe('Floating window manager pointer rAF coalescing', () => {
  let prevWindow: unknown
  let fakeWin: ReturnType<typeof createFakeWindow>

  beforeEach(() => {
    prevWindow = Reflect.get(globalThis, 'window')
    fakeWin = createFakeWindow()
    Reflect.set(globalThis, 'window', fakeWin)
  })

  afterEach(() => {
    if (prevWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Reflect.set(globalThis, 'window', prevWindow)
  })

  test('coalesces rapid pointermove bursts during resize into one rAF configure and commits final size on pointerup', () => {
    const h = createWmHarness()
    const initialPlacement = h.tree.placements.find((p) => p.id === 'wl-1')!.rect
    expect(initialPlacement.width).toBe(400)
    expect(initialPlacement.height).toBe(300 + LayoutConst.TitleBarHeightPx)

    // Start resize at (500, 400): emits initial Resizing configure immediately.
    h.seHandle.dispatchEvent(
      new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0, clientX: 500, clientY: 400 }),
    )
    expect(h.configures).toEqual([
      {
        id: 'wl-1',
        width: 400,
        height: 300,
        states: [WindowStateFlag.Activated, WindowStateFlag.Resizing],
      },
    ])
    h.configures.length = 0

    // Burst of 24 pointermove events (+5px X, +3px Y each => +120px X, +72px Y total) before rAF fires.
    dispatchPointerBurst(fakeWin, 500, 400, 24, 5, 3)
    expect(fakeWin.pendingRafCount()).toBe(1)
    expect(h.configures).toEqual([])

    // Single rAF flushes the entire burst as one configure call.
    expect(fakeWin.flushRaf()).toBe(1)
    expect(h.configures).toEqual([
      {
        id: 'wl-1',
        width: 520,
        height: 372,
        states: [WindowStateFlag.Activated, WindowStateFlag.Resizing],
      },
    ])
    h.configures.length = 0

    // Second burst of 10 moves (+30px X, +20px Y) immediately followed by pointerup before rAF fires.
    dispatchPointerBurst(fakeWin, 620, 472, 10, 3, 2)
    expect(fakeWin.pendingRafCount()).toBe(1)
    expect(h.configures).toEqual([])

    fakeWin.dispatch(new FakeEvent('pointerup'))
    expectSessionCleanedUp(fakeWin)
    expect(h.configures).toEqual([
      {
        id: 'wl-1',
        width: 550,
        height: 392,
        states: [WindowStateFlag.Activated],
      },
    ])

    h.tree.dispose()
  })

  test('coalesces rapid pointermove bursts during move into one rAF rerender and flushes final position on pointerup', () => {
    const h = createWmHarness()
    const startRect = h.tree.placements.find((p) => p.id === 'wl-1')!.rect

    h.bar.dispatchEvent(
      new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 }),
    )
    const beforeMoves = h.layoutReports()

    dispatchPointerBurst(fakeWin, 100, 100, 25, 4, 2)
    expect(fakeWin.pendingRafCount()).toBe(1)
    expect(h.layoutReports()).toBe(beforeMoves)

    expect(fakeWin.flushRaf()).toBe(1)
    expect(h.layoutReports()).toBe(beforeMoves + 1)
    expect(h.tree.placements.find((p) => p.id === 'wl-1')!.rect).toMatchObject({
      x: startRect.x + 100,
      y: startRect.y + 50,
    })

    // Additional pending moves flushed synchronously on pointerup.
    dispatchPointerBurst(fakeWin, 200, 150, 5, 2, 4)
    expect(fakeWin.pendingRafCount()).toBe(1)
    fakeWin.dispatch(new FakeEvent('pointerup'))
    expect(fakeWin.pendingRafCount()).toBe(0)
    expect(fakeWin.cancelledIds.length).toBe(1)
    expect(h.layoutReports()).toBe(beforeMoves + 2)
    expect(h.tree.placements.find((p) => p.id === 'wl-1')!.rect).toMatchObject({
      x: startRect.x + 110,
      y: startRect.y + 70,
    })

    h.tree.dispose()
  })

  const startPendingResizeBurst = (count: number, stepX: number, stepY: number) => {
    const h = createWmHarness()
    h.seHandle.dispatchEvent(
      new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0, clientX: 500, clientY: 400 }),
    )
    h.configures.length = 0
    dispatchPointerBurst(fakeWin, 500, 400, count, stepX, stepY)
    expect(fakeWin.pendingRafCount()).toBe(1)
    return h
  }

  test('aborting the WM signal cancels any pending rAF and prevents post-teardown renders', () => {
    const h = startPendingResizeBurst(20, 5, 5)

    // Dispose triggers AbortController.abort() on the attached WM signal.
    h.tree.dispose()
    expectSessionCleanedUp(fakeWin)
    expect(fakeWin.flushRaf()).toBe(0)
    expect(h.configures).toEqual([])
  })

  test('pointercancel drops pending rAF, detaches listeners, and clears live resizing state', () => {
    const h = startPendingResizeBurst(6, 10, 5)

    fakeWin.dispatch(new FakeEvent('pointercancel'))
    expectSessionCleanedUp(fakeWin)
    expect(fakeWin.flushRaf()).toBe(0)
    // Clearing resizingId emits a non-Resizing configure at the pre-cancel geometry (400x300).
    expect(h.configures).toEqual([
      {
        id: 'wl-1',
        width: 400,
        height: 300,
        states: [WindowStateFlag.Activated],
      },
    ])
    h.configures.length = 0

    // Subsequent unrelated pointer moves and pointerup must not touch the window.
    dispatchPointerBurst(fakeWin, 560, 430, 5, 20, 20)
    fakeWin.dispatch(new FakeEvent('pointerup'))
    expect(fakeWin.pendingRafCount()).toBe(0)
    expect(h.configures).toEqual([])
    h.tree.dispose()
  })
})
