import {
  type CardLookValue,
  LayoutMode,
  WindowStateKey,
  type WindowStateKeyValue,
} from '../contract'
import type { ArrangeReport } from '../engine/arrange'
import { WmCommandKind, type ArrangeCommand, type WmCommand } from '../engine/commands'
import { draggable } from '../engine/drop'
import type { OutputView, WindowView, WmFrame } from '../engine/frame'
import { computeWorkArea, sameDesktop, sameRect, type Point } from '../engine/geometry'
import { canPan } from '../engine/layout-scrolling'
import { Presentation } from '../engine/model'
import {
  FrameTargets,
  isAction,
  PART_CLICK,
  TOGGLE_PARTS,
  WmPart,
  type PartHit,
} from '../sensors/parts'
import type { OutputDrag } from './output-drag'
import type { DragPoint, HeldWindow } from '../sensors/pointer'
import type { HostedKeys } from '../sensors/shortcuts'
import { describeReport } from './announce'
import { ColumnScroll } from './column-scroll'
import { type Box, isBoxCovered, isHiddenByCover, updateCoverage } from './coverage'
import { FocusReveal, sameFocusPlacement } from './focus-reveal'
import { WindowMotion, type Slide } from './motion'
import { DOCUMENT_RETIRED, type WmParts } from './attachment'
import type { DragHint, WmPartView } from './decoration'
import { Decoration, releaseDecoration, type FrameNodes } from './frame-parts'
import {
  blurWithin,
  buildFrame,
  concealFrame,
  detach,
  isElement,
  mountOrigin,
  retire,
  STAND_IN,
  writeFrame,
} from './frame-dom'
import { PhoneView, type PhoneClock } from './phone'
import { COVERED, FrameShownObserver, isFrameShown } from './shown'
import { WindowDrag, type HeldPose } from './window-drag'

export interface MountLookup {
  get(id: string): HTMLElement | undefined
}

export interface FrameViewActions {
  /** Runs commands and draws their frame before returning. */
  run(commands: readonly WmCommand[]): void
  afterRun(action: () => void): void
  /** Whether the engine would run `command` now. */
  allows(command: ArrangeCommand): boolean
  /** A client can leave the desktop before the frame reaches the DOM. */
  currentFrame(): WmFrame
  /** The pointer holds window `id` to move it, or let it go (`null`). */
  held(id: string | null): void
  takeActivation(event: MouseEvent, hit: PartHit): boolean
  /** Focus came into window `id`: the user picked it, or nobody did (`keepLayers`). */
  focus(id: string, keepLayers: boolean): void
  close(id: string): void
  toggle(id: string, state: WindowStateKeyValue): void
  newTerminal(): void
  /** Logical focus as the engine sees it now (DOM focus may already agree). */
  focusedId(): string | null
  /** Called after a frame changed window geometry or visibility in the DOM. */
  layoutApplied(): void
  /** Window `id` was hidden, covered, shown or is about to be, and the browser has yet to paint. */
  shownChanged(id: string): void
}

/**
 * Where the corner of a window's mount is on the page. The window may still slide, fade or be dragged:
 * this is where it belongs.
 */
export interface WindowPlace {
  /** A departing window can still have pixels, but its popups are gone. */
  readonly hidden?: boolean
  /** As the strip is scrolled now. */
  readonly now: Point
  /** As the strip will be scrolled once nothing moves it any more. */
  readonly atRest: Point
}

const FrameDomEvent = {
  Click: PART_CLICK,
  DoubleClick: 'dblclick',
  FocusIn: 'focusin',
} as const

/** `data-wm-dragging` on the layer, while the pointer holds one of its windows. */
const DRAGGING = 'true'
const WINDOW_TOP = '--wos-window-top'

/** A slide decided while writing a frame, started once the strip has its new scroll. */
interface PendingSlide {
  readonly el: HTMLElement
  readonly from: Slide
}

/** A window the pointer let go of, and how it was drawn then. */
interface Landing {
  readonly drag: WindowDrag
  readonly from: HeldPose
}

/** One `render`: what its windows share. */
interface RenderPass {
  /** Include all card slots and any rank a nested flush inherits from the interrupted pass. */
  windowTop: number
  /** A nested flush must deliver the report owed by the pass it replaces. */
  reportLayout: boolean
  /** The last output whose strip move completed, even during a reentrant render. */
  readonly previous: OutputView | null
  readonly relaid: boolean
  /** Phone windows never slide: the strip draws all their motion. */
  readonly single: boolean
  /** Where the strip was scrolled before this render wrote anything. */
  readonly scrollBefore: number
  /** The drag that this render ends. The strip jumps, so every window slides to its place. */
  readonly landing: Landing | null
  readonly slides: PendingSlide[]
  /** Frames shown for the first time, which enter once the phone has drawn its strip. */
  readonly entering: string[]
}

/** Presentation inputs held until a frame actually enters `Presentation.Single`. */
interface PhoneConfig {
  readonly footer: WmParts['footer']
  readonly picker: WmParts['picker']
  readonly signal: AbortSignal
  look: CardLookValue
}

/**
 * Whether this frame moves the strip. A pinned strip is put back on every frame, wherever focus
 * or the browser scrolled it; a free one follows only a new scroll target or front window, so
 * the user's own scroll survives an unfocused window or a title change. Leaving Scrolling
 * returns it to 0.
 */
function movesStrip(output: OutputView, prev: OutputView | null): boolean {
  if (output.scrollPinned) return true
  if (prev === output) return false
  if (output.scrollLeft === null) return (prev?.scrollLeft ?? null) !== null
  if (prev === null) return true
  return prev.scrollLeft !== output.scrollLeft || prev.activeId !== output.activeId
}

function movedFrom(prev: WindowView | null, view: WindowView): boolean {
  return prev !== null && (prev.rect.x !== view.rect.x || prev.rect.y !== view.rect.y)
}

/**
 * Fill changes fit both corners. Other layout changes and drops only slide.
 */
function slides(view: WindowView, prev: WindowView | null, pass: RenderPass): boolean {
  if (pass.single || !prev?.visible || !view.visible) return false
  if (pass.landing) return pass.landing.drag.id !== view.id
  if (prev.maximized !== view.maximized || prev.fullscreen !== view.fullscreen)
    return !sameRect(prev.rect, view.rect)
  return pass.relaid && movedFrom(prev, view)
}

/**
 * Keyed window frames for one output. Builds chrome once per window, moves the registered
 * mount in once and never re-parents it, and writes only the fields that changed.
 */
export class FrameView {
  readonly #lifetime: AbortSignal
  readonly #outputId: string
  readonly #doc: Document
  readonly #layer: HTMLElement
  /** Keep overlays above old ranks while closed windows fade out. */
  #windowTop = 0
  #phone: PhoneView | null = null
  #phoneAbort: AbortController | null = null
  #phoneConfig: PhoneConfig | null = null
  #newTerminalAvailable = true
  /** Holds the Scrolling strip at its full width, however its frames are drawn. */
  readonly #strip: HTMLElement
  /** What became of the last arrange command, for screen readers. */
  readonly #announcement: HTMLElement
  readonly #mounts: MountLookup
  readonly #actions: FrameViewActions
  readonly #targets: FrameTargets
  readonly #marks: HTMLElement
  #presentation: { parts: WmParts; keys: HostedKeys } | null = null
  #hint: WmPartView<DragHint | null> | null = null
  readonly #motion: WindowMotion
  readonly #reveal = new FocusReveal()
  readonly #frames = new Map<string, FrameNodes>()
  readonly #shown: FrameShownObserver
  /** The frame that is drawn, and this output in it. */
  #frame: WmFrame | null = null
  #output: OutputView | null = null
  #placing: RenderPass | null = null
  readonly #scroll: ColumnScroll
  /** The window the pointer holds, and then how it was let go, until that is drawn. */
  #drag: WindowDrag | null = null
  #landing: Landing | null = null
  readonly #clock: PhoneClock
  /** The pointer is down in a window, so the strip holds still, and whether it has yet to move. */
  #stripPressed = false
  #scrollOwed = false

  constructor(
    root: HTMLElement,
    outputId: string,
    mounts: MountLookup,
    lifetime: AbortSignal,
    actions: FrameViewActions,
    clock: PhoneClock,
  ) {
    this.#lifetime = lifetime
    this.#outputId = outputId
    this.#doc = root.ownerDocument
    this.#mounts = mounts
    this.#actions = actions
    this.#motion = new WindowMotion(this.#doc, () => this.#presentation?.parts.animate?.() ?? true)
    this.#clock = clock
    this.#shown = new FrameShownObserver(this.#doc, (frame) => this.#shownChanged(frame), lifetime)
    const layer = this.#doc.createElement('div')
    layer.className = 'wos-wm'
    this.#strip = this.#doc.createElement('div')
    this.#strip.className = 'wos-wm-strip'
    this.#strip.setAttribute('aria-hidden', 'true')
    this.#announcement = this.#doc.createElement('div')
    this.#announcement.className = 'wos-wm-announcement'
    this.#announcement.setAttribute('aria-live', 'polite')
    this.#targets = new FrameTargets(
      layer,
      (event, hit) => this.hit(hit.element) === hit && actions.takeActivation(event, hit),
    )
    this.#marks = this.#doc.createElement('div')
    this.#marks.className = 'wos-wm-marks'
    this.#marks.inert = true
    this.#marks.setAttribute('aria-hidden', 'true')
    layer.append(this.#strip, this.#announcement, this.#marks)
    layer.inert = true
    layer.style.visibility = 'hidden'
    this.#layer = layer
    this.#scroll = new ColumnScroll(
      root,
      layer,
      {
        current: () => {
          if (!this.#presentation || this.#stripPressed || this.#drag || this.#landing) return null
          return actions.currentFrame()
        },
        hit: (target) => this.hit(target),
        focus: (id) => {
          const mount = mounts.get(id)
          if (!mount || !this.mounted(id, mount)) return false
          actions.run([{ kind: WmCommandKind.Focus, id, keepLayers: true }])
          return true
        },
        animated: () => this.#motion.enabled,
        layoutApplied: actions.layoutApplied,
      },
      clock,
      lifetime,
    )
    root.append(layer)
  }

  get layer(): HTMLElement {
    return this.#layer
  }

  get activeId(): string | null {
    return this.#output?.activeId ?? null
  }

  mounted(id: string, expected: HTMLElement): boolean {
    const nodes = this.#frames.get(id)
    return (
      nodes?.mount === expected &&
      !nodes.retired &&
      expected.parentElement === nodes.body &&
      expected.isConnected
    )
  }

  /** Whether the user sees window `id` here; `undefined` when another output has it. */
  shown(id: string): boolean | undefined {
    const frame = this.#frames.get(id)?.frame
    return frame && isFrameShown(frame)
  }

  #shownChanged(frame: Node): void {
    for (const [id, nodes] of this.#frames) {
      if (nodes.frame === frame) return this.#actions.shownChanged(id)
    }
  }

  canPlace(before: WmFrame): boolean {
    return this.#frame === before && this.#canPlace
  }

  get #canPlace(): boolean {
    return (
      !this.#lifetime.aborted &&
      Boolean(this.#presentation) &&
      !this.#placing &&
      !this.#drag &&
      !this.#landing &&
      !this.#stripPressed &&
      !this.gesturing &&
      !this.#layer.inert
    )
  }

  /** Drop the source before a subscriber to either output can observe the new placement. */
  releaseMove(id: string, mount: HTMLElement): void {
    const nodes = this.#frames.get(id)
    if (nodes?.mount !== mount) return
    this.#frames.delete(id)
    this.#motion.stop(nodes.frame)
    detach(nodes)
  }

  /** The prepared frame stays outside the public mount lookup and input targets. */
  prepareMount(before: WmFrame, view: WindowView, mount: HTMLElement) {
    const presentation = this.#presentation
    if (!this.canPlace(before) || this.#frames.has(view.id)) return null
    const placed = concealFrame(this.#layer, this.#phone?.handle ?? null, view, mount)
    if (!placed) return null
    return {
      attached: () =>
        this.#presentation === presentation && this.canPlace(before) && placed.attached(),
      current: placed.current,
      discard: () => {
        if (this.#lifetime.reason !== DOCUMENT_RETIRED) placed.discard()
      },
      promote: () => {
        this.#frames.set(view.id, placed.nodes)
        this.#shown.observe(placed.nodes.frame)
        placed.nodes.frame.inert = false
        placed.nodes.frame.style.visibility = ''
      },
      mounted: () => {
        const frame = this.#frames.get(view.id)
        if (this.#lifetime.aborted || this.#presentation !== presentation) return false
        return (
          frame === placed.nodes && !mount.hidden && this.mounted(view.id, mount) && placed.owned()
        )
      },
    }
  }

  get #presented(): boolean {
    return this.#phoneConfig !== null
  }

  /** A focus effect can draw the new layout. Wait for it to finish before requesting a close. */
  #bindClose(id: string, signal: AbortSignal): () => void {
    const nodes = this.#frames.get(id)
    return () =>
      this.#actions.afterRun(() => {
        if (signal.aborted || !nodes || nodes.retired || this.#frames.get(id) !== nodes) return
        this.#actions.close(id)
      })
  }

  #ensurePhone(): PhoneView | null {
    if (this.#phone) return this.#phone
    const config = this.#phoneConfig
    if (!config) return null
    const { footer, picker, look, signal } = config
    const actions = this.#actions
    const phoneAbort = new AbortController()
    const phone = new PhoneView(
      this.#layer,
      {
        run: (commands) => {
          if (!signal.aborted) actions.run(commands)
        },
        newTerminal: () => {
          if (!signal.aborted) actions.newTerminal()
        },
        frame: (id) => this.#frames.get(id)?.frame,
        bindClose: (id) => this.#bindClose(id, signal),
        animated: () => this.#motion.enabled,
        layoutApplied: () => {
          if (!signal.aborted) actions.layoutApplied()
        },
        footer,
      },
      look,
      this.#clock,
      phoneAbort.signal,
      picker,
    )
    this.#phone = phone
    this.#phoneAbort = phoneAbort
    phone.setNewTerminalAvailable(this.#newTerminalAvailable)
    return phone
  }

  present({ footer, picker }: WmParts, look: CardLookValue, signal: AbortSignal): void {
    const layer = this.#layer
    this.#phoneConfig = { footer, picker, look, signal }
    layer.addEventListener(FrameDomEvent.Click, (event) => this.#onClick(event), { signal })
    layer.addEventListener(FrameDomEvent.DoubleClick, (event) => this.#onDoubleClick(event), {
      signal,
    })
    layer.addEventListener(FrameDomEvent.FocusIn, (event) => this.#onFocusIn(event, signal), {
      signal,
    })
    layer.inert = false
    layer.style.visibility = ''
    signal.addEventListener('abort', () => this.#pause(), { once: true })
  }

  decorate(parts: WmParts, keys: HostedKeys, signal: AbortSignal): void {
    this.#presentation = { parts, keys }
    const hint = parts.dragHint({ slot: this.#marks, signal })
    if (signal.aborted) return hint.dispose()
    this.#hint = hint
    hint.update(null)
  }

  /** Where a window's mount is on the page, or `null` if it is not here. */
  placeOf(id: string): WindowPlace | null {
    const nodes = this.#frames.get(id)
    if (!nodes?.view) return null
    const origin = mountOrigin(this.#layer, nodes, nodes.view.rect)
    // Inactive columns already have viewport coordinates, independent of the current strip.
    if (!nodes.view.visible) return { now: origin, atRest: origin, hidden: true }
    const { x, y } = origin
    return {
      now: { x: x - this.#layer.scrollLeft, y },
      atRest: { x: x - this.#restingScroll, y },
    }
  }

  /** Where the strip is scrolled to once nothing moves it any more. A drag ends at the front window. */
  get #restingScroll(): number {
    const isDue = this.#drag !== null || this.#landing !== null || this.#scrollOwed
    if (isDue) return this.#output?.scrollLeft ?? 0
    return this.#scroll.atRest
  }

  /** Opens or closes the phone overview; `false` where windows are not presented one at a time. */
  toggleOverview(): boolean {
    return this.#phone?.toggle() ?? false
  }

  /** The card with keyboard focus in the open phone overview. */
  get focusedCard(): string | null {
    return this.#phone?.focusedCard ?? null
  }

  /** Says what became of a command in `frame`, which is drawn. */
  arranged(report: ArrangeReport, frame: WmFrame): void {
    if (!this.#presented) return
    this.#announcement.textContent = describeReport(report, frame)
    this.#phone?.arranged(report.command.id)
  }

  setNewTerminalAvailable(available: boolean): void {
    this.#newTerminalAvailable = available
    this.#phone?.setNewTerminalAvailable(available)
  }

  /** Lays the phone overview's cards out in another look. */
  setCardLook(look: CardLookValue): void {
    if (this.#phoneConfig) this.#phoneConfig.look = look
    this.#phone?.setLook(look)
  }

  /** A phone gesture or desktop pan is in progress. */
  get gesturing(): boolean {
    return this.#scroll.gesturing || Boolean(this.#phone?.dragging)
  }

  /** Abandons input on Escape, blur or exclusive control. */
  cancelGestures(): boolean {
    if (this.#scroll.gesturing) {
      this.#scroll.go(this.#output?.scrollLeft ?? 0, true)
      this.#actions.layoutApplied()
      return true
    }
    return this.#phone?.cancelGestures() ?? false
  }

  /**
   * Picks up window `id` for the pointer that pressed it at `press` and is at `pointer` now, both
   * on the page; `null` when it can't move where it is.
   */
  lift(
    id: string,
    press: Point,
    pointer: DragPoint,
    crossing: OutputDrag | null,
  ): HeldWindow | null {
    const frame = this.#frame
    const nodes = this.#frames.get(id)
    if (!this.#hint || !frame || !nodes?.view || this.#drag || !draggable(frame, id)) return null
    const layer = this.#layer
    const element = nodes.frame
    const scroll = layer.scrollLeft
    const { rect } = nodes.view
    const origin = layer.getBoundingClientRect()
    const { x, y } = this.#motion.pickUp(element, origin, scroll, rect)
    const drag = new WindowDrag({
      id,
      element,
      crossing,
      layer,
      origin: { x: origin.left, y: origin.top },
      scroll,
      corner: { x: rect.x + x, y: rect.y + y },
      press,
      pointer,
      frame,
      clock: this.#clock,
      animated: this.#motion.enabled,
      hint: this.#hint,
      allows: (command) => this.#actions.allows(command),
    })
    // Pickup takes over the strip. A press during the callback has its own hold.
    this.#stripPressed = false
    this.#drag = drag
    layer.dataset.wmDragging = DRAGGING
    this.#updateCoverage()
    this.#actions.held(id)
    if (this.#drag === drag) drag.start()
    return this.#heldBy(drag)
  }

  /**
   * What the pointer does with a window that it holds. A drag can end by itself while the pointer is
   * still down, so everything goes through `whileHeld`: nothing the pointer does after that arrives.
   */
  #heldBy(drag: WindowDrag): HeldWindow {
    const holds = () => this.#drag === drag
    const whileHeld =
      <Args extends unknown[]>(act: (...args: Args) => void) =>
      (...args: Args) => {
        if (holds()) act(...args)
      }
    return {
      element: drag.element,
      get held() {
        return holds()
      },
      move: whileHeld((pointer: DragPoint) => drag.move(pointer)),
      drop: whileHeld(() => this.#drop(drag)),
      settle: whileHeld(() => this.#settle(drag)),
      putBack: whileHeld(() => this.#land(drag)),
    }
  }

  /**
   * A missed release keeps a single-desktop floating move at its last pressed place. Multi-output
   * drags cannot tell whether a missed release happened locally or outside the viewport, so they
   * and non-floating drags go back.
   */
  #settle(drag: WindowDrag): void {
    if (this.#output?.layout !== LayoutMode.Floating || drag.crossing) return this.#land(drag)
    this.#drop(drag)
  }

  /** Lets the window go where it is, with one command if that changes anything. */
  #drop(drag: WindowDrag): void {
    if (this.#frames.get(drag.id)?.retired) return this.#land(drag)
    const crossing = drag.crossing
    if (crossing && !crossing.local) {
      const deliver = crossing.release()
      if (this.#drag !== drag) return
      this.#land(drag)
      deliver?.()
      return
    }
    if (crossing && !crossing.confirmLocal()) return this.#land(drag)
    if (!this.#letGo(drag)) return
    const { target } = drag
    if (target) this.#actions.run([target])
    if (this.#landing?.drag === drag) this.render(this.#frame!)
  }

  /** Draws the window back in its place. */
  #land(drag: WindowDrag): void {
    if (!this.#letGo(drag)) return
    // Pickup can replace this mount before its new window record is delivered.
    if (this.#frames.get(drag.id)?.retired) {
      this.#landing = null
      drag.letGo()
      return
    }
    this.render(this.#frame!)
  }

  /** The next render lands this window. A newer press can still hold the strip. */
  #letGo(drag: WindowDrag): boolean {
    const presentation = this.#presentation
    this.#drag = null
    if (!this.#stripPressed) this.#scrollOwed = false
    this.#landing = { drag, from: drag.end() }
    delete this.#layer.dataset.wmDragging
    this.#actions.held(null)
    if (presentation && presentation === this.#presentation && !this.#drag) drag.clearHint()
    // Either callback can retire this presentation or draw the landing synchronously.
    return this.#landing?.drag === drag
  }

  /** The pointer is down in a window, so the strip under it holds still until it is let go. */
  holdStrip(): void {
    this.#stripPressed = true
    if (this.#scroll.hold()) this.#scrollOwed = true
  }

  /** The strip goes to the front window if that changed meanwhile, unless the browser pans it. */
  releaseStrip(panned: boolean): void {
    const owed = this.#stripPressed && this.#scrollOwed
    this.#freeStrip()
    if (!owed) return
    this.#scroll.release(this.#output?.scrollLeft ?? 0, panned)
    this.#actions.layoutApplied()
  }

  #freeStrip(): void {
    this.#stripPressed = false
    this.#scrollOwed = false
  }

  /** Whether the window that the pointer holds can go on moving, as `frame` has it. */
  #carriesOn({ id }: WindowDrag, frame: WmFrame, output: OutputView): boolean {
    const { layout, viewport } = this.#output!
    if (!output.windowIds.includes(id) || !draggable(frame, id)) return false
    const nodes = this.#frames.get(id)
    if (!nodes || nodes.retired || nodes.mount !== this.#mounts.get(id)) return false
    if (output.layout !== layout) return false
    if (output.viewport === viewport) return true
    // A focus change can show or hide the touch keys. Recompute the drop in the new work area.
    return (
      output.viewport.keyboardInsetBottom !== viewport.keyboardInsetBottom &&
      sameDesktop(output.viewport, viewport)
    )
  }

  stopMotion(): void {
    this.#motion.stopAll()
    this.#updateCoverage()
  }

  render(frame: WmFrame, notify = false): void {
    const output = frame.outputs.get(this.#outputId)
    if (!output) return
    if (this.#drag && !this.#carriesOn(this.#drag, frame, output)) {
      // Releasing the window can detach this output or flush a newer frame into it.
      const previous = this.#frame
      this.#letGo(this.#drag)
      if (this.#lifetime.aborted || this.#frame !== previous) return
    }
    const landing = this.#landing
    const prev = this.#output
    this.#frame = frame
    this.#output = output
    // Read before anything is written: a write can shrink the strip and clamp its scroll.
    const scrolling = output.scrollLeft !== null || (prev?.scrollLeft ?? null) !== null
    const pass: RenderPass = {
      windowTop: Math.max(this.#placing?.windowTop ?? this.#windowTop, output.windowIds.length),
      reportLayout: notify || Boolean(this.#placing?.reportLayout),
      previous: this.#placing ? this.#placing.previous : prev,
      relaid: prev !== null && prev.layout !== output.layout,
      single: output.presentation === Presentation.Single,
      scrollBefore: scrolling ? this.#layer.scrollLeft : 0,
      landing,
      slides: [],
      entering: [],
    }
    this.#placing = pass
    if (
      prev &&
      (prev.activeWorkspaceId !== output.activeWorkspaceId ||
        pass.relaid ||
        prev.presentation !== output.presentation)
    ) {
      this.#motion.stopAll()
      if (this.#placing !== pass) return
    }
    if (prev !== output && this.#applyOutput(output, prev)) pass.reportLayout = true
    for (const id of output.liveWindowIds) {
      const view = frame.windows.get(id)
      if (!view) continue
      pass.windowTop = Math.max(pass.windowTop, view.zIndex)
      this.#applyWindow(view, pass)
      if (this.#placing !== pass) return
    }
    this.#reserveTop(pass.windowTop)
    this.#removeStale(new Set(output.liveWindowIds), pass)
    if (this.#placing !== pass) return
    this.#drag?.update(frame)
    if (this.#placing !== pass) return
    // A part can abort during its update. Until now pause() must still be able to release the pose.
    this.#landing = null
    this.#placing = null
    const scrolled = this.#moveStrip(output, pass.previous, pass)
    // Each slide starts where its frame was on screen, before the strip under it jumped.
    for (const { el, from } of pass.slides) {
      const start = scrolled ? { ...from, x: from.x + scrolled } : from
      this.#motion.slide(el, start, () => this.#settled())
    }
    if (landing) this.#comeDown(landing, scrolled)
    const wasPresented = this.#presented
    const phone = pass.single ? this.#ensurePhone() : this.#phone
    if (wasPresented && !this.#presented) return
    phone?.render(frame, output)
    if (this.#phone !== phone) return
    for (const id of pass.entering) this.#enter(id, pass)
    this.#reveal.update()
    this.#updateCoverage()
    if (pass.reportLayout || scrolled !== 0 || landing) this.#actions.layoutApplied()
  }

  #settled(): void {
    this.#reveal.update()
    this.#updateCoverage()
    this.#actions.layoutApplied()
  }

  /** The pointer moves the window it holds without a render, so that one counts as moving. */
  #updateCoverage(): void {
    const stack = updateCoverage(
      this.#frames.values(),
      (frame) => frame === this.#drag?.element || this.#motion.moving(frame),
      this.#output?.presentation === Presentation.Single,
    )
    this.#reserveTop(this.#motion.order.update(stack))
  }

  #reserveTop(rank: number): void {
    if (rank <= this.#windowTop) return
    this.#windowTop = rank
    this.#layer.style.setProperty(WINDOW_TOP, String(rank))
  }

  /** Brings the window that was let go from where it was drawn to its place, unless it closed. */
  #comeDown({ drag, from }: Landing, scrolled: number): void {
    const nodes = this.#frames.get(drag.id)
    if (!nodes?.view || nodes.frame !== drag.element) return
    const view = nodes.view
    drag.letGo()
    if (!view.visible) return
    const { rect } = view
    const start = { x: from.x - rect.x + scrolled, y: from.y - rect.y }
    this.#motion.land(drag.element, start, from.width / rect.width, () => this.#settled())
  }

  /** Moves the strip if this frame does, or owes it while the pointer is down. */
  #moveStrip(output: OutputView, prev: OutputView | null, pass: RenderPass): number {
    const free = output.scrollLeft !== null && !output.scrollPinned
    const interactive = this.#presented && this.#frame!.layers.length === 0
    const strays = this.#scroll.listen(interactive && canPan(output) ? output : null)
    const lands = pass.landing !== null && output.scrollLeft !== null
    if (!strays && !lands && !movesStrip(output, prev)) return 0
    if (free && (this.#stripPressed || this.#drag)) {
      this.#scrollOwed = true
      return 0
    }
    this.#scrollOwed = false
    return this.#applyScroll(output, pass)
  }

  #applyOutput(output: OutputView, prev: OutputView | null): boolean {
    const layer = this.#layer
    if (prev?.layout !== output.layout) {
      layer.className = `wos-wm wos-wm-${output.layout}`
      layer.dataset.wmMode = output.layout
    }
    if (prev?.presentation !== output.presentation) {
      layer.dataset.wmPresentation = output.presentation
    }
    if (prev?.stripWidth !== output.stripWidth) {
      this.#strip.style.width = `${output.stripWidth ?? 0}px`
    }
    return prev?.layout !== output.layout || prev.presentation !== output.presentation
  }

  /**
   * Moves the strip to the output's scroll (0 outside Scrolling), after the windows and before
   * their slides start. The strip element keeps the target in range, so the browser never clamps
   * it. Sliding frames carry the motion and a pinned strip holds still, so then the strip jumps;
   * otherwise it follows the presentation's motion preference. Returns how far it moved.
   */
  #applyScroll(output: OutputView, pass: RenderPass): number {
    const target = output.scrollLeft ?? 0
    const jumps =
      !this.#presentation ||
      pass.slides.length > 0 ||
      pass.landing !== null ||
      output.scrollPinned ||
      pass.previous?.activeWorkspaceId !== output.activeWorkspaceId
    this.#scroll.go(target, jumps)
    return target - pass.scrollBefore
  }

  /** Writes one window; a slide it should play is queued on the pass to start after scroll. */
  #applyWindow(view: WindowView, pass: RenderPass): void {
    let nodes = this.#frames.get(view.id)
    if (nodes && (nodes.retired || nodes.mount !== this.#mounts.get(view.id))) {
      this.#motion.stop(nodes.frame)
      this.#frames.delete(view.id)
      detach(nodes)
      // The old disposer can synchronously present and mount this ID again.
      if (this.#placing !== pass) return
      nodes = undefined
    }
    nodes ??= this.#build(view)
    if (!nodes) return
    if (nodes.view === view && !pass.landing) {
      if (!nodes.decoration && this.#presentation) {
        this.#decorate(nodes)
        pass.reportLayout = true
      }
      return
    }
    const prev = nodes.view
    nodes.view = view
    const { frame } = nodes
    const from =
      this.#presented && slides(view, prev, pass)
        ? this.#motion.slideOrigin(frame, this.#layer, pass.scrollBefore, prev!, view)
        : null
    const hiding = prev?.visible && !view.visible
    const toggling = prev && prev.visible !== view.visible && prev.minimized !== view.minimized
    const minimize =
      toggling &&
      this.#presented &&
      !pass.single &&
      !isHiddenByCover(nodes) &&
      pass.previous?.activeWorkspaceId === this.#output?.activeWorkspaceId
    if (minimize) {
      const work = computeWorkArea(this.#output!.viewport)
      this.#motion.minimize(frame, view, work.y + work.height, () => this.#settled())
    } else if (hiding || from || view.interacting || movedFrom(prev, view)) this.#motion.stop(frame)
    if (writeFrame(nodes, view, prev)) pass.reportLayout = true
    if (!nodes.decoration) this.#decorate(nodes)
    else if (view !== prev) nodes.decoration.update(view)
    if (from) pass.slides.push({ el: nodes.frame, from })
    if (!prev && view.visible) pass.entering.push(view.id)
    if (!hiding) return
    // Let the next client inherit the keyboard during its focus effect before clearing stale focus.
    this.#actions.afterRun(() => {
      if (!frame.hidden || this.#actions.currentFrame().windows.get(view.id)?.visible !== false)
        return
      blurWithin(frame)
      if (frame.hidden && this.#motion.moving(frame)) frame.inert = true
    })
  }

  /**
   * A phone's strip draws where a window is, so there a new one only fades in, and one the strip
   * brings in is opaque from the start: the screen behind it never shows through.
   */
  #enter(id: string, pass: RenderPass): void {
    const nodes = this.#frames.get(id)
    if (!nodes || !this.#presented || this.#phone?.arriving(id)) return
    if (pass.single && this.#phone && !this.#phone.animated) return
    this.#motion.enter(nodes, pass.single, () => this.#settled())
  }

  #decorate(nodes: FrameNodes): void {
    if (!this.#presentation) return
    const { parts, keys } = this.#presentation
    const decoration = new Decoration()
    nodes.decoration = decoration
    try {
      decoration.mount(nodes, this.#targets, parts.frame, keys)
    } catch (error) {
      if (nodes.decoration === decoration) releaseDecoration(nodes)
      throw error
    }
  }

  #build(view: WindowView): FrameNodes | undefined {
    const mount = this.#mounts.get(view.id)
    if (!mount || mount.ownerDocument !== this.#doc) return undefined
    const nodes = buildFrame(this.#doc, view, mount)
    this.#frames.set(view.id, nodes)
    this.#shown.observe(nodes.frame)
    this.#layer.insertBefore(nodes.frame, this.#phone?.handle ?? null)
    return nodes
  }

  #removeStale(live: ReadonlySet<string>, pass: RenderPass): void {
    for (const [id, nodes] of Array.from(this.#frames)) {
      if (live.has(id)) continue
      if (this.#placing !== pass) break
      this.#frames.delete(id)
      pass.reportLayout = true
      // A card already left (flicked away, or out of the overview): no fade where it was.
      nodes.decoration?.retire()
      // A relocated window is still live elsewhere. Only a closing client that shows can fade here.
      const moved = this.#frame?.windows.has(id)
      if (
        moved ||
        this.#placing !== pass ||
        !nodes.view?.visible ||
        !this.#presented ||
        isHiddenByCover(nodes) ||
        this.#phone?.posed(id)
      ) {
        this.#motion.stop(nodes.frame)
        detach(nodes)
        continue
      }
      retire(nodes)
      // One that closes in the pointer's hands fades where it is held.
      this.#motion.exit(nodes, pass.single || pass.landing?.drag.id === id, () => detach(nodes))
    }
  }

  /** End the outgoing frame's input now. Its paint lasts until removal or the end of the fade. */
  retireMount(id: string, mount: HTMLElement): void {
    const nodes = this.#frames.get(id)
    if (nodes?.mount !== mount) return
    nodes.retired = true
    if (this.#drag?.id === id) this.#drag.crossing?.end()
    const decoration = nodes.decoration
    try {
      this.#phone?.retireMount(id)
    } finally {
      // A card disposer can replace the frame before returning.
      decoration?.retire()
    }
  }

  hit(target: EventTarget | null): PartHit | null {
    if (!this.#presentation) return null
    const hit = this.#targets.hit(target)
    if (!hit) return null
    const nodes = this.#frames.get(hit.windowId)
    if (!nodes?.view?.visible || nodes.retired || nodes.mount !== this.#mounts.get(hit.windowId))
      return null
    const current = this.#actions.currentFrame().windows.get(hit.windowId)
    return current?.visible && current.output === this.#outputId ? hit : null
  }

  #onClick(event: MouseEvent): void {
    const hit = this.hit(event.target)
    if (!hit || !isAction(hit.part)) return
    if (!this.#actions.takeActivation(event, hit)) return
    event.stopPropagation()
    const { windowId: id } = hit
    const state = TOGGLE_PARTS.get(hit.part)
    if (state === undefined) return this.#actions.close(id)
    if (state !== WindowStateKey.Minimized) return this.#actions.toggle(id, state)
    // Minimize never raises its target. Only a keyboard user on the disappearing
    // button needs the already focused client in this document to reclaim focus.
    const commands: WmCommand[] = [{ kind: WmCommandKind.ToggleState, id, state }]
    const focused = this.#actions.focusedId()
    if (
      focused &&
      focused !== id &&
      this.#frames.has(focused) &&
      hit.element.contains(this.#doc.activeElement)
    ) {
      commands.push({ kind: WmCommandKind.Focus, id: focused, keepLayers: true })
    }
    this.#actions.run(commands)
  }

  /** Double-clicking a title bar maximizes or restores its window. */
  #onDoubleClick(event: MouseEvent): void {
    const hit = this.hit(event.target)
    if (hit?.part !== WmPart.Title || !this.#actions.takeActivation(event, hit)) return
    this.#actions.toggle(hit.windowId, WindowStateKey.Maximized)
  }

  #onFocusIn(event: FocusEvent, signal: AbortSignal): void {
    const target = event.target
    const hit = this.hit(target)
    if (!hit) return
    const { windowId: id, part } = hit
    if (this.#actions.focusedId() !== id) {
      if (part === WmPart.Control || isAction(part)) this.#revealControl(hit, target)
      else this.#actions.focus(id, this.#tookOver(event.relatedTarget, id))
    }

    const nodes = this.#frames.get(id)
    const output = this.#output
    if (!nodes?.view || !output || !isElement(target) || target === nodes.mount || !this.#canPlace)
      return
    const view = nodes.view
    this.#reveal.request({
      layer: this.#layer,
      target,
      view,
      output,
      signal,
      current: () =>
        this.#canPlace &&
        this.hit(target) === hit &&
        sameFocusPlacement(view, output, this.#actions.currentFrame()),
      moving: () => this.#motion.moving(nodes.frame),
      place: (command) => this.#actions.run([command]),
    })
  }

  /** Leave visible controls alone. If raising the window focused its client, give Tab its target back. */
  #revealControl(hit: PartHit, target: EventTarget | null): void {
    const control = this.#doc.activeElement as HTMLElement | null
    if (!control || control !== target || !this.#obscuredControl(hit.windowId, control)) return
    this.#actions.focus(hit.windowId, false)
    const nodes = this.#frames.get(hit.windowId)
    if (nodes?.body.contains(this.#doc.activeElement) && this.hit(control) === hit)
      control.focus({ preventScroll: true })
  }

  /** A pinned fill hides even columns outside its rectangle. The active column can sit above it. */
  #obscuredControl(id: string, control: HTMLElement): boolean {
    const nodes = this.#frames.get(id)
    if (!nodes?.view) return false
    if (nodes.frame.hasAttribute(COVERED)) return true
    if (this.#output?.layout === LayoutMode.Floating)
      return this.#behindFloatingWindows(nodes.frame, nodes.view, control)
    if (!this.#output?.scrollPinned || this.#output.activeId === id) return false
    return !nodes.view.maximized && !nodes.view.fullscreen
  }

  /** A hit on another live frame distinguishes overlap from clipping. Leave exposed edges alone. */
  #behindFloatingWindows(frame: HTMLElement, view: WindowView, control: HTMLElement): boolean {
    if (this.#stripPressed || this.#drag || this.#motion.moving(frame)) return false
    const box = control.getBoundingClientRect()
    if (!box.width || !box.height) return false
    const hit = this.hit(this.#doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    if (!hit) return false
    const front = this.#frames.get(hit.windowId)!.frame
    if (front === frame || this.#motion.moving(front)) return false
    return isBoxCovered(box, this.#stillFramesAbove(view))
  }

  #stillFramesAbove({ zIndex }: WindowView): Box[] {
    return Array.from(this.#frames.values())
      .filter(
        ({ frame, view }) => view?.visible && view.zIndex > zIndex && !this.#motion.moving(frame),
      )
      .map(({ frame }) => frame.getBoundingClientRect())
  }

  /** The content of `id` is there and takes the focus from its stand-in. The user picked nothing. */
  #tookOver(from: EventTarget | null, id: string): boolean {
    return this.hit(from)?.windowId === id && isElement(from) && from.hasAttribute(STAND_IN)
  }

  /** Keep live mounts and their last positions while the output has no presentation. */
  #pause(): void {
    if (this.#lifetime.reason === DOCUMENT_RETIRED) return this.#retireDocument()
    if (this.#scroll.listen(null)) this.#scroll.go(this.#output?.scrollLeft ?? 0, true)
    const phone = this.#phone
    const phoneAbort = this.#phoneAbort
    this.#phone = null
    this.#phoneAbort = null
    this.#phoneConfig = null
    this.#presentation = null
    this.#layer.inert = true
    this.#layer.style.visibility = 'hidden'
    this.#announcement.textContent = ''
    if (this.#drag) this.#letGo(this.#drag)
    this.#landing?.drag.letGo()
    this.#landing = null
    this.#freeStrip()
    phoneAbort?.abort()
    phone?.dispose(this.#frame)
    this.#hint?.dispose()
    this.#hint = null
    this.#marks.replaceChildren()
    for (const nodes of this.#frames.values()) {
      this.#motion.stop(nodes.frame)
      releaseDecoration(nodes)
    }
    this.#motion.stopAll()
    // Delivery already consumed this frame. Complete interrupted placement without parts,
    // before a popup asks for the client origin or a replacement can present.
    if (this.#placing && !this.#lifetime.aborted) return this.render(this.#frame!, true)
    // Popups live outside this layer. Report its disappearance while the mounts are still here.
    if (this.#frames.size > 0) this.#actions.layoutApplied()
  }

  /** Hiding, disabling or removing a focused field's ancestors during pagehide can
   * crash WebKit. Quiesce the presentation and let document destruction remove them. */
  #retireDocument(): void {
    this.#placing = null
    this.#presentation = null
    const drag = this.#drag
    this.#drag = null
    drag?.stop()
    this.#phoneAbort?.abort()
    this.#phoneAbort = null
    this.#phone?.retireDocument()
    this.#phone = null
    this.#phoneConfig = null
    this.#hint?.dispose()
    this.#hint = null
    for (const nodes of this.#frames.values()) {
      this.#motion.forget(nodes.frame)
      nodes.decoration?.dispose()
    }
    this.#motion.stopAll()
    if (drag) this.#actions.held(null)
  }

  dispose(): void {
    this.#placing = null
    if (this.#lifetime.reason === DOCUMENT_RETIRED) return this.#frames.clear()
    for (const nodes of this.#frames.values()) detach(nodes)
    this.#frames.clear()
    this.#layer.remove()
  }
}
