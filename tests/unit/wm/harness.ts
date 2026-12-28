import { expect } from 'bun:test'
import { defaultWindowParts } from '../../../src/wm/defaults'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  MAIN_OUTPUT,
  NO_CONFIGURE,
  WindowKind,
  WmCommandKind,
  WmEngine,
  WmViews,
  type AddWindowCommand,
  type ArrangeReport,
  type CardFooter,
  type ConfigureSerial,
  type DismissReasonValue,
  type FrameClock,
  type KeyboardClient,
  type LayerEntry,
  type PlaceCommand,
  type LayoutModeValue,
  type ViewportMetrics,
  type WindowStateFlagValue,
  type WmCommand,
  type WmOutput,
  type WmViewsOptions,
} from '../../../src/wm'
import type { Platform } from '@shaulavo/hotkeys'
import { FakeDocument, type FakeEvent, type FakeElement } from './fake-dom'

/** A frame clock that runs callbacks only when the test says so. */
export class ManualClock implements FrameClock {
  readonly #queue = new Map<number, () => void>()
  readonly cancelled: number[] = []
  #next = 1

  requestFrame(callback: () => void): number {
    const handle = this.#next++
    this.#queue.set(handle, callback)
    return handle
  }

  cancelFrame(handle: number): void {
    if (this.#queue.delete(handle)) this.cancelled.push(handle)
  }

  /** Runs every pending callback; returns how many ran. */
  tick(): number {
    const due = Array.from(this.#queue.values())
    this.#queue.clear()
    for (const callback of due) callback()
    return due.length
  }

  get pending(): number {
    return this.#queue.size
  }
}

export interface ConfigureCall {
  readonly id: string
  readonly width: number
  readonly height: number
  readonly states: readonly WindowStateFlagValue[]
  readonly force: boolean
}

export interface EffectLog {
  readonly configures: ConfigureCall[]
  readonly focusChanged: (string | null)[]
  readonly focusRefreshed: string[]
  readonly closes: string[]
  readonly dismissed: { readonly layer: LayerEntry; readonly reason: DismissReasonValue }[]
  readonly reports: ArrangeReport[]
  /** Every effect in emission order, by port method name. */
  readonly order: string[]
}

export function emptyLog(): EffectLog {
  return {
    configures: [],
    focusChanged: [],
    focusRefreshed: [],
    closes: [],
    dismissed: [],
    reports: [],
    order: [],
  }
}

export function clearLog(log: EffectLog): void {
  log.configures.length = 0
  log.focusChanged.length = 0
  log.focusRefreshed.length = 0
  log.closes.length = 0
  log.dismissed.length = 0
  log.reports.length = 0
  log.order.length = 0
}

export interface EngineHarness {
  readonly engine: WmEngine
  readonly clock: ManualClock
  readonly log: EffectLog
  /** The serial of the last configure each window was sent. */
  readonly serials: Map<string, ConfigureSerial>
  /** Runs inside a port effect, to exercise re-entry. */
  onEffect: ((name: string) => void) | null
}

export interface EngineHarnessInit {
  readonly viewport?: ViewportMetrics
  readonly layout?: LayoutModeValue
}

export function createEngine(init: EngineHarnessInit = {}): EngineHarness {
  const clock = new ManualClock()
  const log = emptyLog()
  const serials = new Map<string, ConfigureSerial>()
  const harness: EngineHarness = {
    engine: undefined as unknown as WmEngine,
    clock,
    log,
    serials,
    onEffect: null,
  }
  const note = (name: string) => {
    log.order.push(name)
    harness.onEffect?.(name)
  }
  const engine = new WmEngine(
    {
      configure: ({ id, size: { width, height }, states, force, serial }) => {
        log.configures.push({ id, width, height, states, force })
        serials.set(id, serial)
        note('configure')
      },
      focusChanged: (id) => {
        log.focusChanged.push(id)
        note('focusChanged')
      },
      focusRefreshed: (id) => {
        log.focusRefreshed.push(id)
        note('focusRefreshed')
      },
      closeRequested: (id) => {
        log.closes.push(id)
        note('closeRequested')
      },
      layerDismissed: (layer, reason) => {
        log.dismissed.push({ layer, reason })
        note('layerDismissed')
      },
      arranged: (report) => {
        log.reports.push(report)
        note('arranged')
      },
    },
    { clock, viewport: init.viewport ?? DEFAULT_VIEWPORT, layout: init.layout },
  )
  Object.assign(harness, { engine })
  return harness
}

export function addWayland(
  id: string,
  committed: { width: number; height: number },
  extra: Partial<Omit<AddWindowCommand, 'kind' | 'id' | 'windowKind' | 'committed'>> = {},
): AddWindowCommand {
  return {
    kind: WmCommandKind.AddWindow,
    id,
    windowKind: WindowKind.Wayland,
    committed,
    ...extra,
  }
}

export function addTerminal(
  id: string,
  extra: Partial<Omit<AddWindowCommand, 'kind' | 'id' | 'windowKind'>> = {},
): AddWindowCommand {
  return { kind: WmCommandKind.AddWindow, id, windowKind: WindowKind.Terminal, ...extra }
}

/** A client commits a size once it has acknowledged the last configure it was sent. */
export function commitSize(h: EngineHarness, id: string, width: number, height: number): void {
  const answers = h.serials.get(id) ?? NO_CONFIGURE
  h.engine.run([{ kind: WmCommandKind.CommitSize, id, width, height, answers }])
}

export function rectOf(harness: EngineHarness, id: string) {
  return harness.engine.frame.get().windows.get(id)?.rect
}

/** The rank the frame uses outside a drag or the phone's card strip. */
export function windowLevel(frame: FakeElement): number {
  return Number.parseInt(frame.style.getPropertyValue('--wos-window-level'), 10)
}

/** The highest rank reserved below this output's overlays. */
export function windowTop(layer: FakeElement): number {
  return Number.parseInt(layer.style.getPropertyValue('--wos-window-top'), 10)
}

/** Puts the corner of a floating window at (`x`, `y`). */
export function placeAt(id: string, x: number, y: number): PlaceCommand {
  return { kind: WmCommandKind.Place, id, to: { kind: DestinationKind.Position, x, y } }
}

/** Moves a floating window from where it is drawn, as dropping it does. */
export function moveBy(h: EngineHarness, id: string, dx: number, dy: number): WmCommand {
  const { x, y } = rectOf(h, id)!
  return placeAt(id, x + dx, y + dy)
}

/** A phone: a touch screen narrower than the mobile breakpoint. */
export const MOBILE_VIEWPORT: ViewportMetrics = {
  ...DEFAULT_VIEWPORT,
  width: 390,
  height: 844,
  coarsePointer: true,
}

export interface ViewHarness extends EngineHarness {
  readonly doc: FakeDocument
  readonly root: FakeElement
  readonly views: WmViews
  readonly abort: AbortController
  readonly presentation: AbortController
  readonly output: WmOutput
  layoutApplied: number
  /** The screen under the output, and whether cards draw it now. */
  readonly footer: { height: number; covered: boolean }
  newTerminals: number
  /** Opens the window the shell would, when one is asked for. */
  openTerminal: ((output: string) => void) | null
  /** The window the pointer holds to move it. */
  held: string | null
  /** What the views read as the current time, in ms. */
  time: number
  /** The shell's overview chord handler; the views' own toggle unless a test replaces it. */
  toggleOverview: () => boolean
  client: KeyboardClient | null
  /** Creates a mount (with a child canvas), registers it and adds the window. */
  mount(command: AddWindowCommand): {
    readonly mount: FakeElement
    readonly canvas: FakeElement
  }
  frameOf(id: string): FakeElement
  part(id: string, className: string): FakeElement
}

export interface ViewHarnessInit
  extends EngineHarnessInit, Pick<WmViewsOptions, 'readViewport' | 'canTransfer' | 'onOutputDrop'> {
  readonly onWindowHeld?: (id: string | null) => void
  /** Shortcut matching and labels; Linux unless a test asks for another. */
  readonly platform?: Platform
}

export function fakeFooter({ doc, footer }: ViewHarness): CardFooter {
  return {
    height: () => footer.height,
    picture: () => {
      const picture = doc.createElement('div')
      picture.className = 'footer-picture'
      return picture as unknown as HTMLElement
    },
    cover: (covered) => {
      footer.covered = covered
    },
  }
}

/** An engine plus views on a fake document, wired like the desktop shell. */
export function createViews(init: ViewHarnessInit = {}): ViewHarness {
  const base = createEngine(init)
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  doc.body.append(root)
  const abort = new AbortController()
  const harness = base as ViewHarness
  Object.assign(harness, {
    doc,
    root,
    abort,
    layoutApplied: 0,
    footer: { height: 0, covered: false },
    newTerminals: 0,
    openTerminal: null,
    held: null,
    time: 0,
    client: null,
  })
  const focusEffects = new Set(['focusChanged', 'focusRefreshed'])
  base.onEffect = (name) => {
    if (focusEffects.has(name)) base.engine.frame.flush()
    if (name === 'arranged') views.arranged(base.log.reports.at(-1)!)
  }
  const views = new WmViews({
    engine: base.engine,
    readViewport: init.readViewport,
    onOutputDrop: init.onOutputDrop,
    canTransfer: init.canTransfer,
    clock: base.clock,
    client: () => harness.client,
    onNewTerminal: (output) => {
      harness.newTerminals++
      harness.openTerminal?.(output)
    },
    onToggleOverview: () => harness.toggleOverview(),
    onLayoutApplied: () => {
      harness.layoutApplied++
    },
    onWindowHeld: (id) => {
      harness.held = id
      init.onWindowHeld?.(id)
    },
    timers: {
      setTimer: (callback) => doc.defaultView.setTimeout(callback),
      clearTimer: (handle) => doc.defaultView.clearTimeout(handle),
    },
    platform: init.platform ?? 'linux',
    now: () => harness.time,
  })
  Object.assign(harness, { views, toggleOverview: () => views.toggleOverview() })
  const output = views.attachOutput(MAIN_OUTPUT, root as unknown as HTMLElement, abort.signal)
  const presentation = new AbortController()
  Object.assign(harness, { output, presentation })
  output.present(
    { ...defaultWindowParts, pageKeys: true, footer: fakeFooter(harness) },
    presentation.signal,
  )
  harness.mount = (command) => {
    const mount = doc.createElement('div')
    const canvas = doc.createElement('canvas')
    mount.append(canvas)
    views.registerMount(command.id, mount as unknown as HTMLElement)
    base.engine.run([command])
    base.engine.frame.flush()
    return { mount, canvas }
  }
  harness.frameOf = (id) =>
    root.findFirst((el) => el.dataset.windowId === id && el.tagName === 'SECTION')!
  harness.part = (id, className) =>
    harness.frameOf(id).findFirst((el) => el.classList.contains(className))!
  return harness
}

/** The replacement press owns the strip until its own release. */
export function expectDeferredScroll(h: ViewHarness, layer: FakeElement, release: FakeEvent) {
  const requested = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
  expect(requested).toBeGreaterThan(0)
  expect(layer.scrollLeft).toBe(0)
  h.doc.body.dispatchEvent(release)
  expect(layer.scrollLeft).toBe(requested)
}
