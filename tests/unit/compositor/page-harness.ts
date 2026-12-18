import { afterEach, beforeEach, expect } from 'bun:test'
import { WorkerInType } from '../../../src/compositor/index'
import { FakeEvent, type FakeElement, type FakeEventInit } from '../wm/fake-dom'
import { createHostHarness, installHostGlobals, type HostHarness } from './host-harness'
import { ackConfigure, CLIENT, Id, openWindow, setup } from './worker-client'
import { type ModelRect } from './wayland-model'
import { createReadGate, type ReadGate } from './worker-harness'

/** Each window and popup by its surface, with what it shows from the bottom to the top. */
export type Screen = Readonly<Record<number, readonly string[]>>

/** A canvas on screen: its surface, the width of its frame, which names the buffer, and its place. */
export function layer(surfaceId: number, width: number, x = 0, y = 0): string {
  return `${surfaceId} shows ${width} at ${x},${y}`
}

function isHidden(element: FakeElement | null): boolean {
  for (let cursor = element; cursor; cursor = cursor.parentElement) {
    if (cursor.hidden || cursor.style.visibility === 'hidden') return true
  }
  return false
}

function px(value: string | undefined): number {
  return Number.parseInt(value ?? '', 10) || 0
}

/** How much `inset(top right bottom left)` cuts off each side of an element. */
function cutsOf(clipPath: string | undefined): readonly number[] {
  return clipPath ? Array.from(clipPath.matchAll(/-?\d+/g), Number) : [0, 0, 0, 0]
}

interface ShownLayer {
  readonly z: number
  readonly shown: string
}

/** A canvas on the page, from the corner of the root surface, and the width of its frame. */
interface Box {
  readonly box: ModelRect
  readonly frameWidth: number | undefined
}

function boxOf({ style }: FakeElement): ModelRect {
  return { x: px(style.left), y: px(style.top), width: px(style.width), height: px(style.height) }
}

/** The element of a window or popup that has its canvases. A window is that element itself. */
function surfaceHostIn(root: FakeElement): FakeElement | null {
  return root.findFirst((element) => element.classList.contains('wayland-surface-host'))
}

export class Page {
  readonly gate: ReadGate
  readonly host: HostHarness
  readonly #runFrame: () => void

  constructor(runFrame: () => void) {
    this.#runFrame = runFrame
    this.host = createHostHarness()
    this.gate = createReadGate((message) => this.host.deliver(message))
    this.gate.connect(CLIENT)
  }

  /** Sends requests and returns once the worker has handled all of them. */
  send(...requests: readonly (Uint8Array | readonly Uint8Array[])[]): Promise<void> {
    return this.gate.send(CLIENT, requests.flat() as Uint8Array[])
  }

  /** What the page shows. */
  screen(): Screen {
    return Object.fromEntries(
      Array.from(this.#shown(), ([surfaceId, layers]) => [
        surfaceId,
        layers.map(({ shown }) => shown),
      ]),
    )
  }

  /**
   * Where each canvas that a window or popup shows is in its order. The window's surface has 0,
   * and surfaces that do not show take a place too.
   */
  order(rootSurface: number): readonly number[] {
    return (this.#shown().get(rootSurface) ?? []).map(({ z }) => z)
  }

  /** The canvases that the page lays out in a window or popup, also before their frames arrive. */
  boxes(rootSurface: number): readonly Box[] {
    const root = this.#rootOf(rootSurface)
    if (!root || isHidden(root)) return []
    const { canvases, visible } = this.host.display
    const here = new Map([[root, true]])
    return Array.from(canvases).flatMap(([id, element]) => {
      const canvas = element as unknown as FakeElement
      if (isHidden(canvas) || !this.#layersAround(here, canvas)) return []
      return [{ box: boxOf(canvas), frameWidth: visible.get(id)?.width }]
    })
  }

  /**
   * The part of its surface that a window or popup shows on the page, or `null` for one that is
   * not open. The window manager must have the same size.
   */
  window(rootSurface: number): ModelRect | null {
    const root = this.#rootOf(rootSurface)
    const host = root && surfaceHostIn(root)
    if (!host) return null
    const [top, right, bottom, left] = cutsOf(host.style.clipPath)
    const size = {
      width: px(host.style.width) - left! - right!,
      height: px(host.style.height) - top! - bottom!,
    }
    expect(px(host.style.left) + left!).toBe(0)
    expect(px(host.style.top) + top!).toBe(0)
    for (const [id, element] of this.host.mounts) {
      if (element !== (root as unknown)) continue
      expect(this.host.engine.get(id)?.committed).toEqual(size)
    }
    return { x: left!, y: top!, ...size }
  }

  /** Canvases are found through the display, so a lost one is missing here. */
  #shown(): Map<number, readonly ShownLayer[]> {
    const roots = new Map<FakeElement, ShownLayer[]>()
    for (const element of this.#roots()) if (!isHidden(element)) roots.set(element, [])
    for (const [id, frame] of this.host.display.visible) {
      const canvas = this.host.display.canvases.get(id) as unknown as FakeElement | undefined
      if (!canvas || isHidden(canvas)) continue
      const { x, y } = boxOf(canvas)
      const shown = layer(Number(canvas.dataset.surface), frame.width, x, y)
      this.#layersAround(roots, canvas)?.push({ z: px(canvas.style.zIndex), shown })
    }
    return new Map(
      Array.from(roots, ([element, layers]) => [
        Number(element.dataset.surface),
        layers.toSorted((a, b) => a.z - b.z),
      ]),
    )
  }

  /** Waits until the page shows this. */
  async shows(expected: Screen): Promise<void> {
    const want = JSON.stringify(expected)
    await this.until(
      () => JSON.stringify(this.screen()) === want,
      () => `the page to show ${want}, not ${JSON.stringify(this.screen())}`,
    )
  }

  /** Runs the page's animation frames and the messages both ways until the condition holds. */
  async until(condition: () => boolean, what: () => string): Promise<void> {
    await this.gate.waitFor(() => {
      this.step()
      return condition()
    }, what)
  }

  /** Passes the worker what the host sent, and runs one animation frame. */
  step(): void {
    this.#runFrame()
    for (const message of this.host.posted.splice(0)) {
      if (message.type !== WorkerInType.Init) this.gate.session.handleMessage(message)
    }
  }

  /** Sends a pointer event to a window or popup, at a point from the corner of its surface. */
  pointer(type: string, rootSurface: number, x: number, y: number, init: FakeEventInit = {}): void {
    const root = this.#rootOf(rootSurface)
    const at = { clientX: x, clientY: y }
    const host = root && surfaceHostIn(root)
    if (!host) throw new Error(`no window or popup for surface ${rootSurface}`)
    host.dispatchEvent(new FakeEvent(type, { ...init, ...at }))
  }

  dispose(): void {
    this.gate.dispose()
    this.host.dispose()
  }

  #rootOf(surfaceId: number): FakeElement | undefined {
    return this.#roots().find((element) => element.dataset.surface === String(surfaceId))
  }

  #roots(): FakeElement[] {
    const windows = Array.from(this.host.mounts.values()) as unknown as FakeElement[]
    const popups: FakeElement[] = []
    const overlay = this.host.overlay as unknown as FakeElement
    overlay.findFirst((element) => {
      if (element.classList.contains('wayland-popup')) popups.push(element)
      return false
    })
    return windows.concat(popups)
  }

  #layersAround<T>(roots: ReadonlyMap<FakeElement, T>, canvas: FakeElement): T | undefined {
    for (let cursor = canvas.parentElement; cursor; cursor = cursor.parentElement) {
      const layers = roots.get(cursor)
      if (layers) return layers
    }
    return undefined
  }
}

/**
 * Gives each test of the enclosing `describe` a client with an unmapped window, whose requests go
 * through the real worker to the real host.
 */
export function installPage(): () => Page {
  const frames = installHostGlobals()
  let page: Page

  beforeEach(async () => {
    page = new Page(() => frames.tick())
    await page.send(setup, openWindow)
    await ackConfigure(page.gate, Id.ParentXdg)
  })

  afterEach(() => page.dispose())

  return () => page
}
