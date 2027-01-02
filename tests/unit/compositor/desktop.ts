import { defaultWindowParts } from '../../../src/wm/defaults'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
  WindowKind,
  WmCommandKind,
  WmViews,
  type KeyboardClient,
  type ResizeEdgeValue,
  type WindowPlace,
  type WmCommand,
  type WmEngine,
  type WmOutput,
} from '../../../src/wm'
import { FakeEvent, type FakeAnimation, type FakeDocument, type FakeElement } from '../wm/fake-dom'
import type { ManualClock } from '../wm/harness'
import type { PagePoint } from './host-harness'
import type { Random } from './seeded-random'

/** What the shell shows above its windows. */
const BAR_HEIGHT = 40
export const DESKTOP_VIEWPORT = {
  ...DEFAULT_VIEWPORT,
  height: DEFAULT_VIEWPORT.height - BAR_HEIGHT,
}
export const SECOND_OUTPUT = 'desktop-2'
const FRAME_TAG = 'SECTION'
const INSTANT = 'instant'
const PINNED = 'pinned'
const RUNNING = 'running'
const FRAME_MS = 16
/** Where the pointer takes a window, from its corner. */
const GRIP: PagePoint = { x: 40, y: 12 }
const TITLE_CLASS = 'wos-win-bar'

export interface DesktopEvents {
  /** What has the keyboard while a window with an app has the focus. */
  client(): KeyboardClient | null
  layoutApplied(): void
  /** The pointer drags window `id`, or let it go (`null`). */
  windowHeld(id: string | null): void
}

function add(a: PagePoint, b: PagePoint): PagePoint {
  return { x: a.x + b.x, y: a.y + b.y }
}

/** What a `translate` property, or a `transform`, moves the corner of an element by. */
function translation(value: string | number | undefined): PagePoint {
  const css = String(value ?? '')
  const [first = 0, second = 0] = Array.from(css.matchAll(/-?[\d.]+(?=px)/g), Number)
  return css.startsWith('translateY') ? { x: 0, y: first } : { x: first, y: second }
}

function running(element: FakeElement): readonly FakeAnimation[] {
  return element.animations.filter(({ playState }) => playState === RUNNING)
}

/** Scrolls the layer as a browser does: smoothly where the style sheet says so. */
class Strip {
  readonly #layer: FakeElement
  #at = 0
  #target = 0
  #isNews = false

  constructor(layer: FakeElement) {
    this.#layer = layer
    Object.defineProperty(layer, 'scrollLeft', {
      get: () => this.at,
      set: (left: number) => {
        this.#scrollTo(left, !this.#isSmooth)
      },
    })
    layer.scrollTo = ({ left = 0, behavior }) =>
      this.#scrollTo(left, behavior === INSTANT || !this.#isSmooth)
  }

  /** The content may have become narrower since it was scrolled. */
  get at(): number {
    this.#at = this.#inRange(this.#at)
    return this.#at
  }

  get target(): number {
    return this.#inRange(this.#target)
  }

  get isMoving(): boolean {
    return this.at !== this.target
  }

  /** Goes on towards the target by this part of the way. */
  advance(part: number): void {
    this.#at = this.at + (this.target - this.at) * part
    this.#isNews = true
    this.tell()
    if (!this.isMoving) this.#dispatch('scrollend')
  }

  scrollByUser(distance: number): void {
    if (!this.#isSmooth) return
    this.#scrollTo(this.at + distance, true)
    this.tell()
    this.#dispatch('scrollend')
  }

  /** A browser fires the event with the next animation frame. */
  tell(): void {
    if (!this.#isNews) return
    this.#isNews = false
    this.#dispatch('scroll')
  }

  get #isSmooth(): boolean {
    const { wmMode, wmScroll } = this.#layer.dataset
    return wmMode === LayoutMode.Scrolling && wmScroll !== PINNED
  }

  #scrollTo(left: number, isJump: boolean): void {
    this.#target = this.#inRange(left)
    if (!isJump) return
    this.#at = this.#target
    this.#isNews = true
  }

  #inRange(left: number): number {
    const strip = this.#layer.findFirst((element) => element.classList.contains('wos-wm-strip'))
    const width = Number.parseFloat(strip?.style.width ?? '') || 0
    return Math.max(0, Math.min(left, width - DESKTOP_VIEWPORT.width))
  }

  #dispatch(type: string): void {
    this.#layer.dispatchEvent(new FakeEvent(type, { bubbles: false }))
  }
}

/**
 * The real window manager on a page that lays out its windows as the style sheet does. They slide,
 * fade and scroll, and go on with that only when the test says so.
 */
export class Desktop {
  readonly #engine: WmEngine
  readonly #clock: ManualClock
  readonly views: WmViews
  #output: WmOutput
  readonly firstPresentation = new AbortController()
  readonly #stage: FakeElement
  #strip: Strip
  readonly #newElement: () => FakeElement
  #abort = new AbortController()
  stageTop = BAR_HEIGHT
  #now = 0
  /** Where the pointer is while its button is down. */
  #pointer: PagePoint | null = null
  #isDragging = false

  constructor(engine: WmEngine, clock: ManualClock, stage: FakeElement, events: DesktopEvents) {
    this.#engine = engine
    this.#clock = clock
    this.#stage = stage
    const doc = stage.ownerDocument
    this.#newElement = () => doc.createElement('div')
    doc.defaultView.prefersReducedMotion = false
    this.views = new WmViews({
      engine,
      clock,
      client: events.client,
      onNewTerminal: () => {},
      onToggleOverview: () => false,
      onLayoutApplied: () => {
        this.#layOutFrames()
        events.layoutApplied()
      },
      onWindowHeld: (id) => {
        this.#isDragging = id !== null
        events.windowHeld(id)
      },
      now: () => this.#now,
    })
    this.#output = this.#attach()
    this.#strip = new Strip(this.#layer)
    this.present(this.firstPresentation.signal)
  }

  #attach(): WmOutput {
    const stage = this.#stage as unknown as HTMLElement
    const output = this.views.attachOutput(MAIN_OUTPUT, stage, this.#abort.signal)
    this.#layer.getBoundingClientRect = () => ({ left: 0, top: this.stageTop, width: 0, height: 0 })
    return output
  }

  remount(): void {
    this.#abort = new AbortController()
    this.#output = this.#attach()
    this.#strip = new Strip(this.#layer)
    this.present()
  }

  present(signal = this.#abort.signal, frame = defaultWindowParts.frame): void {
    this.#present(this.#output, signal, frame)
  }

  #present(output: WmOutput, signal: AbortSignal, frame = defaultWindowParts.frame): void {
    const footer = {
      height: () => 0,
      picture: () => this.#newElement() as unknown as HTMLElement,
      cover: () => {},
    }
    output.present({ ...defaultWindowParts, frame, pageKeys: true, footer }, signal)
  }

  /** Opens a second desktop in a browser window of its own. */
  openSecond(doc: FakeDocument): void {
    const stage = doc.createElement('div')
    doc.body.append(stage)
    this.run({ kind: WmCommandKind.AttachOutput, id: SECOND_OUTPUT, viewport: DESKTOP_VIEWPORT })
    const { signal } = this.#abort
    const element = stage as unknown as HTMLElement
    this.#present(this.views.attachOutput(SECOND_OUTPUT, element, signal), signal)
  }

  /** The window manager draws its windows in here, the first time before it has been set up. */
  get #layer(): FakeElement {
    return this.#stage.children.at(-1)!
  }

  registerMount(id: string, element: HTMLElement): void {
    this.views.registerMount(id, element)
    const mount = element as unknown as FakeElement
    mount.getBoundingClientRect = () => this.#boxOf(this.#frameOf(mount))
  }

  unregisterMount(id: string, element: HTMLElement): void {
    this.views.unregisterMount(id, element)
  }

  /** The surfaces whose windows are on the page. */
  mountedSurfaces(): string[] {
    const surfaces: string[] = []
    this.#layer.findFirst((element) => {
      const { surface } = element.dataset
      if (surface !== undefined && element.tagName !== 'CANVAS') surfaces.push(surface)
      return false
    })
    return surfaces.toSorted()
  }

  adopt(id: string, edge: ResizeEdgeValue | null): boolean {
    return this.#views.adopt(id, edge)
  }

  placeOf(id: string): WindowPlace | null {
    return this.views.placeOf(id)
  }

  /** Where a window goes by itself if the test lets it. */
  destinationOf(mount: FakeElement): PagePoint | null {
    this.draw()
    const frame = this.#frameOf(mount)
    return frame && this.#at(translation(frame.style.translate), this.#scrollTarget)
  }

  /** The end of a drag brings the strip to the front window. */
  get #scrollTarget(): number {
    if (!this.#isDragging) return this.#strip.target
    return this.#engine.frame.get().outputs.get(MAIN_OUTPUT)?.scrollLeft ?? 0
  }

  draw(): void {
    this.#engine.frame.flush()
  }

  run(...commands: readonly WmCommand[]): void {
    this.#engine.run(commands)
    this.draw()
  }

  /** One animation frame of the page. It leaves everything that moves where it is. */
  tick(): void {
    this.#now += FRAME_MS
    this.#clock.tick()
    this.#strip.tell()
  }

  /** Opens a window that belongs to no client. */
  openTerminal(id: string): void {
    this.registerMount(id, this.#newElement() as unknown as HTMLElement)
    this.run({ kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.Terminal })
  }

  /** Presses a resize handle and lets go of it, which ends any motion of the window. */
  touchHandle(id: string): void {
    this.run({ kind: WmCommandKind.BeginResize, id, edge: ResizeEdge.BottomRight })
    this.run({ kind: WmCommandKind.EndInteraction })
  }

  get isDragging(): boolean {
    return this.#isDragging
  }

  /** The pointer takes a window by its title bar and moves by this much, if the window can go along. */
  pickUp(mount: FakeElement, by: PagePoint): void {
    this.letGo()
    this.draw()
    const frame = this.#frameOf(mount)
    const bar = frame?.findFirst(({ classList }) => classList.contains(TITLE_CLASS))
    if (!bar) return
    const { left, top } = this.#boxOf(frame)
    const at = add({ x: left, y: top }, GRIP)
    this.#point(bar, 'pointerdown', at)
    this.movePointer(add(at, by))
    if (!this.#isDragging) this.letGo()
  }

  movePointer(to: PagePoint): void {
    this.#point(this.#body, 'pointermove', to)
  }

  /** The button is up, or the drag is called off. */
  letGo(isCalledOff = false): void {
    if (!this.#pointer) return
    const type = isCalledOff && this.#isDragging ? 'pointercancel' : 'pointerup'
    this.#point(this.#body, type, this.#pointer)
    this.#pointer = null
    this.draw()
  }

  scrollByUser(distance: number): void {
    this.#strip.scrollByUser(distance)
  }

  /** Goes on with something that moves. */
  advance(random: Random): void {
    const animations = this.#animations()
    const isStripNext = animations.length === 0 || random.chance(0.5)
    if (this.#strip.isMoving && isStripNext) this.#strip.advance(random.chance(0.5) ? 1 : 0.5)
    else if (animations.length > 0) random.pick(animations).finish()
  }

  /** The strip is on its way to where the window manager wants it. */
  get isScrolling(): boolean {
    return this.#strip.isMoving
  }

  /** The windows have slid and faded to where they belong. The strip under them may go on. */
  finishAnimations(): void {
    for (const animation of this.#animations()) animation.finish()
  }

  /** Nothing moves after this. */
  settle(): void {
    this.tick()
    this.finishAnimations()
    if (this.#strip.isMoving) this.#strip.advance(1)
  }

  dispose(): void {
    this.#abort.abort()
  }

  get #body(): FakeElement {
    return this.#stage.ownerDocument.body
  }

  #point(target: FakeElement, type: string, at: PagePoint): void {
    this.#pointer = at
    const buttons = type === 'pointerup' ? 0 : 1
    const { x: clientX, y: clientY } = at
    const init = { pointerType: 'mouse', clientX, clientY, buttons }
    target.dispatchEvent(new FakeEvent(type, init))
  }

  #animations(): readonly FakeAnimation[] {
    return this.#layer.children.flatMap(running)
  }

  #frameOf(mount: FakeElement): FakeElement | null {
    const frame = mount.parentElement?.parentElement
    return frame?.tagName === FRAME_TAG ? frame : null
  }

  /** A frame starts to slide from where it is drawn, so it needs a place before that. */
  #layOutFrames(): void {
    for (const frame of this.#layer.children) {
      if (frame.tagName === FRAME_TAG) frame.getBoundingClientRect = () => this.#boxOf(frame)
    }
  }

  #boxOf(frame: FakeElement | null) {
    if (!frame) return { left: 0, top: 0, width: 0, height: 0 }
    const slid = running(frame).map(({ keyframes }) => translation(keyframes[0]?.transform))
    const moved = slid.concat(translation(frame.style.transform))
    const inLayer = moved.reduce(add, translation(frame.style.translate))
    const { x, y } = this.#at(inLayer, this.#strip.at)
    return { left: x, top: y, width: 0, height: 0 }
  }

  #at(inLayer: PagePoint, scrollLeft: number): PagePoint {
    return add(inLayer, { x: -scrollLeft, y: this.stageTop })
  }
}
