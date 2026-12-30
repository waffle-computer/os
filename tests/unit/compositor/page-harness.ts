import { afterEach, beforeEach, expect, spyOn } from 'bun:test'
import {
  WlBufferEvent,
  WorkerInType,
  type PopupPlacement,
  type WorkerInMessage,
  type WorkerOutMessage,
} from '../../../src/compositor/index'
import { WindowStateKey, WmCommandKind } from '../../../src/wm'
import { FakeEvent, type FakeDocument, type FakeElement, type FakeEventInit } from '../wm/fake-dom'
import { FakeGpuClient } from './fake-gpu'
import {
  createHostHarness,
  installHostGlobals,
  type HostHarness,
  type HostHarnessOptions,
} from './host-harness'
import {
  ackConfigure,
  bindGpuManager,
  CLIENT,
  draw,
  Id,
  openWindow,
  setup,
  WIDE,
} from './worker-client'
import { type ModelRect } from './wayland-model'
import { createReadGate, pidOf, type ReadGate } from './worker-harness'
import { drawnSurfaces } from './worker-turns'

/** What the page tells the worker that a client waits for. */
const ANSWERS: readonly WorkerInMessage['type'][] = [
  WorkerInType.GpuBound,
  WorkerInType.PopupPlaced,
]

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

type PageOptions = Pick<HostHarnessOptions, 'hasDesktop' | 'onFocusChanged' | 'platform'>

export class Page {
  readonly gate: ReadGate
  readonly host: HostHarness
  /** What draws the client's WebGPU frames. */
  readonly gpu: FakeGpuClient
  /** Commits that came before the page was done with an earlier one of the same surface. */
  readonly early: string[] = []
  /** The worker hears only with the next `step` which commits the page is done with. */
  answersLate = false
  /** Hears where the page puts each popup, right then. */
  onPlaced: (placement: PopupPlacement) => void = () => {}
  /** The surfaces of each commit that the worker has not heard of yet. */
  readonly #unfinished = new Map<number, readonly string[]>()
  readonly #done: number[] = []
  #hasAnswered = false
  readonly #runFrame: () => void

  constructor(runFrame: () => void, options: PageOptions = {}) {
    this.#runFrame = runFrame
    const onCommitDone = (commitId: number) => {
      this.#done.push(commitId)
      if (!this.answersLate) queueMicrotask(() => this.#passDone())
    }
    const onPosted = (message: WorkerInMessage) => {
      if (message.type === WorkerInType.PopupPlaced) this.onPlaced(message.placement)
      queueMicrotask(() => this.#passAnswers())
    }
    this.host = createHostHarness({}, { ...options, onCommitDone, onPosted })
    this.gpu = new FakeGpuClient(this.host.display, pidOf(CLIENT))
    this.host.openGpuClient(this.gpu)
    this.gate = createReadGate((message) => {
      this.#checkTurn(message)
      this.host.receive(message)
    })
    this.gate.connect(CLIENT)
  }

  /** Sends requests and returns once the worker has handled all of them. */
  async send(...requests: readonly (Uint8Array | readonly Uint8Array[])[]): Promise<void> {
    this.#hasAnswered = false
    await this.gate.send(CLIENT, requests.flat() as Uint8Array[])
    // What the client hears because of an answer may come after the end of its requests.
    if (this.#hasAnswered) await this.gate.send(CLIENT, [])
  }

  #passAnswers(): void {
    if (this.#passAll(ANSWERS)) this.#hasAnswered = true
  }

  /** Lets everything on its way to the screen go on: pixel reads, and the frames after them. */
  letGo(): void {
    this.gate.release()
    this.host.display.hold = false
    this.host.display.settle()
  }

  /** Switches to another tab or back, which the worker hears at once. */
  setHidden(isHidden: boolean): void {
    const doc = this.host.overlay.ownerDocument as unknown as FakeDocument
    doc.visibilityState = isHidden ? 'hidden' : 'visible'
    doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
    this.#passAll([WorkerInType.PageVisibility])
  }

  /** How often the client has got the buffer back. */
  releases(buffer: number): number {
    const isRelease = ({ objectId, opcode }: { objectId: number; opcode: number }) =>
      objectId === buffer && opcode === WlBufferEvent.Release
    return this.gate.events(CLIENT).filter(isRelease).length
  }

  /**
   * Passes the worker the messages of these types, and leaves the others for the next `step`.
   * Returns whether there were any.
   */
  #passAll(types: readonly WorkerInMessage['type'][]): boolean {
    const { posted } = this.host
    const passed = posted.filter(({ type }) => types.includes(type))
    if (passed.length === 0) return false
    posted.splice(0, posted.length, ...posted.filter((message) => !passed.includes(message)))
    for (const message of passed) this.gate.session.handleMessage(message)
    return true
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

  /**
   * The canvases that the page lays out in a window or popup, from the bottom to the top, also
   * before their frames arrive.
   */
  boxes(rootSurface: number): readonly Box[] {
    const root = this.#rootOf(rootSurface)
    if (!root || isHidden(root)) return []
    const { canvases, visible } = this.host.display
    const here = new Map([[root, true]])
    return Array.from(canvases)
      .flatMap(([id, element]) => {
        const canvas = element as unknown as FakeElement
        if (isHidden(canvas) || !this.#layersAround(here, canvas)) return []
        const z = px(canvas.style.zIndex)
        return [{ z, box: boxOf(canvas), frameWidth: visible.get(id)?.width }]
      })
      .toSorted((a, b) => a.z - b.z)
      .map(({ box, frameWidth }) => ({ box, frameWidth }))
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

  /**
   * What a surface has on its canvas, also while that does not show, and the part of a window or
   * popup that is its window.
   */
  pictureOf(surfaceId: number): {
    readonly buffer: number | undefined
    readonly size: number | undefined
    readonly geometry: ModelRect | null
  } {
    const { canvases, visible } = this.host.display
    const entry = Array.from(canvases).findLast(
      ([, canvas]) => canvas.dataset.surface === String(surfaceId),
    )
    const size = entry && boxOf(entry[1] as unknown as FakeElement).width
    const buffer = entry && visible.get(entry[0])?.width
    return { buffer, size, geometry: this.window(surfaceId) }
  }

  /** Where the page has put a popup, or `null` if none is open on that surface. */
  popupAt(rootSurface: number): { readonly x: number; readonly y: number } | null {
    const box = this.popupBox(rootSurface)
    return box && { x: box.x, y: box.y }
  }

  /** The same with its size. */
  popupBox(rootSurface: number): ModelRect | null {
    const root = this.#rootOf(rootSurface)
    return root?.classList.contains('wayland-popup') ? boxOf(root) : null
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
  async shows(expected: Screen | (() => Screen)): Promise<void> {
    const want = () => JSON.stringify(typeof expected === 'function' ? expected() : expected)
    await this.until(
      () => JSON.stringify(this.screen()) === want(),
      () => `the page to show ${want()}, not ${JSON.stringify(this.screen())}`,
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
    this.host.desktop?.tick()
    for (const message of this.host.posted.splice(0)) {
      if (message.type !== WorkerInType.Init) this.gate.session.handleMessage(message)
    }
    this.#passDone()
  }

  #passDone(): void {
    // The page asks for what it lost before it says that it is done.
    this.#passAll([WorkerInType.SurfaceFullRefresh])
    for (const commitId of this.#done.splice(0)) {
      this.#unfinished.delete(commitId)
      this.gate.session.handleMessage({ type: WorkerInType.CommitDone, commitId })
    }
  }

  #checkTurn(message: WorkerOutMessage): void {
    if (!('commitId' in message)) return
    const surfaces = drawnSurfaces(message)
    const busy = new Set(Array.from(this.#unfinished.values()).flat())
    this.early.push(...surfaces.filter((key) => busy.has(key)))
    this.#unfinished.set(message.commitId, surfaces)
  }

  /** Sends a pointer event to a window or popup, at a point from the corner of its surface. */
  pointer(type: string, rootSurface: number, x: number, y: number, init: FakeEventInit = {}): void {
    const root = this.#rootOf(rootSurface)
    const at = { clientX: x, clientY: y }
    const host = root && surfaceHostIn(root)
    if (!host) throw new Error(`no window or popup for surface ${rootSurface}`)
    host.dispatchEvent(new FakeEvent(type, { ...init, ...at }))
  }

  /** Asks the window to be maximized or not, and returns once the client has agreed to it. */
  async maximize(value: boolean): Promise<void> {
    const [id] = this.host.mounts.keys()
    const state = WindowStateKey.Maximized
    this.host.engine.run([{ kind: WmCommandKind.StateRequest, id: id!, state, value }])
    this.step()
    await this.send()
    await ackConfigure(this.gate, Id.ParentXdg)
  }

  dispose(): void {
    this.gate.dispose()
    this.host.dispose()
  }

  #rootOf(surfaceId: number): FakeElement | undefined {
    return this.#roots().find((element) => element.dataset.surface === String(surfaceId))
  }

  #roots(): FakeElement[] {
    const mounts = Array.from(this.host.mounts.values()) as unknown as FakeElement[]
    const windows = mounts.filter((element) => element.isConnected)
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

/** Every size the window manager is told, with the configure it answers. */
export function recordSizes({ host }: Page) {
  const run = spyOn(host.engine, 'run')
  return () =>
    run.mock.calls
      .flatMap(([commands]) => commands)
      .flatMap((command) => (command.kind === WmCommandKind.CommitSize ? [command] : []))
}

/**
 * Gives each test of the enclosing `describe` a client with an unmapped window, whose requests go
 * through the real worker to the real host.
 */
export function installPage(options: PageOptions = {}): () => Page {
  let page: Page
  // Hooks run in the order they are registered, and the host still needs its globals here.
  afterEach(() => page.dispose())
  const frames = installHostGlobals()

  beforeEach(async () => {
    page = new Page(() => frames.tick(), options)
    await page.send(setup, bindGpuManager, openWindow)
    await ackConfigure(page.gate, Id.ParentXdg)
  })

  return () => page
}

/** As `installPage`, with the first frame of the window on the page. */
export function installDrawnPage(): () => Page {
  const page = installPage()

  beforeEach(async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
  })

  return page
}
