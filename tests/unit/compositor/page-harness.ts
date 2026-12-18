import { afterEach, beforeEach, expect } from 'bun:test'
import { WorkerInType } from '../../../src/compositor/index'
import { FakeEvent, type FakeElement, type FakeEventInit } from '../wm/fake-dom'
import { createHostHarness, installHostGlobals, type HostHarness } from './host-harness'
import { ackConfigure, CLIENT, Id, openWindow, setup } from './worker-client'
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

interface ShownLayer {
  readonly z: number
  readonly shown: string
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

  /** Canvases are found through the display, so a lost one is missing here. */
  #shown(): Map<number, readonly ShownLayer[]> {
    const roots = new Map<FakeElement, ShownLayer[]>()
    for (const element of this.#roots()) if (!isHidden(element)) roots.set(element, [])
    for (const [id, frame] of this.host.display.visible) {
      const canvas = this.host.display.canvases.get(id) as unknown as FakeElement | undefined
      if (!canvas || isHidden(canvas)) continue
      const { left, top, zIndex, visibility } = canvas.style
      expect(visibility).not.toBe('hidden')
      const layers = this.#layersAround(roots, canvas)
      const surfaceId = Number(canvas.dataset.surface)
      layers?.push({ z: px(zIndex), shown: layer(surfaceId, frame.width, px(left), px(top)) })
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
    const host = root?.findFirst((element) => element.classList.contains('wayland-surface-host'))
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
    this.host.overlay.findFirst((element) => {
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
