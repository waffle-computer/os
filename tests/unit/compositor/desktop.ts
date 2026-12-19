import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
  WindowKind,
  WmCommandKind,
  WmViews,
  type WmCommand,
  type WmEngine,
} from '../../../src/wm'
import { FakeEvent, type FakeAnimation, type FakeElement } from '../wm/fake-dom'
import type { ManualClock } from '../wm/harness'
import type { PagePoint } from './host-harness'
import type { Random } from './seeded-random'

/** What the shell shows above its windows. */
const BAR_HEIGHT = 40
export const DESKTOP_VIEWPORT = {
  ...DEFAULT_VIEWPORT,
  height: DEFAULT_VIEWPORT.height - BAR_HEIGHT,
}
const FRAME_TAG = 'SECTION'
const INSTANT = 'instant'
const PINNED = 'pinned'
const RUNNING = 'running'

function add(a: PagePoint, b: PagePoint): PagePoint {
  return { x: a.x + b.x, y: a.y + b.y }
}

/** What a `translate` property, or a `transform` that does nothing else, moves an element by. */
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
  readonly #views: WmViews
  readonly #stage: FakeElement
  readonly #strip: Strip
  readonly #newElement: () => FakeElement
  readonly #abort = new AbortController()

  constructor(
    engine: WmEngine,
    clock: ManualClock,
    stage: FakeElement,
    onLayoutApplied: () => void,
  ) {
    this.#engine = engine
    this.#clock = clock
    this.#stage = stage
    const doc = stage.ownerDocument
    this.#newElement = () => doc.createElement('div')
    doc.defaultView.prefersReducedMotion = false
    this.#views = new WmViews({
      engine,
      clock,
      client: () => null,
      onNewTerminal: () => {},
      onToggleConsole: () => {},
      onToggleOverview: () => false,
      onLayoutApplied: () => {
        this.#layOutFrames()
        onLayoutApplied()
      },
      footer: {
        height: () => 0,
        picture: () => this.#newElement() as unknown as HTMLElement,
        cover: () => {},
      },
    })
    this.#views.attachOutput(MAIN_OUTPUT, stage as unknown as HTMLElement, this.#abort.signal)
    this.#layer.getBoundingClientRect = () => ({ left: 0, top: BAR_HEIGHT, width: 0, height: 0 })
    this.#strip = new Strip(this.#layer)
  }

  /** The window manager draws its windows in here, the first time before it has been set up. */
  get #layer(): FakeElement {
    return this.#stage.children.at(-1)!
  }

  registerMount(id: string, element: HTMLElement): void {
    this.#views.registerMount(id, element)
    const mount = element as unknown as FakeElement
    mount.getBoundingClientRect = () => this.#boxOf(this.#frameOf(mount))
  }

  unregisterMount(id: string): void {
    this.#views.unregisterMount(id)
  }

  restingPlace(id: string): PagePoint | null {
    return this.#views.restingPlace(id)
  }

  /** Where a window goes by itself if the test lets it. */
  destinationOf(mount: FakeElement): PagePoint | null {
    this.draw()
    const frame = this.#frameOf(mount)
    return frame && this.#at(translation(frame.style.translate), this.#strip.target)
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

  drag(id: string, dx: number, dy: number): void {
    this.run({ kind: WmCommandKind.BeginMove, id })
    this.run({ kind: WmCommandKind.PointerDelta, dx, dy })
    this.run({ kind: WmCommandKind.EndInteraction })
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
    const moved = running(frame).map(({ keyframes }) => translation(keyframes[0]?.transform))
    const inLayer = moved.reduce(add, translation(frame.style.translate))
    const { x, y } = this.#at(inLayer, this.#strip.at)
    return { left: x, top: y, width: 0, height: 0 }
  }

  #at(inLayer: PagePoint, scrollLeft: number): PagePoint {
    return add(inLayer, { x: -scrollLeft, y: BAR_HEIGHT })
  }
}
