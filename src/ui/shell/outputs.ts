import {
  MAIN_OUTPUT,
  WmCommandKind,
  type WmEngine,
  type WmParts,
  type WmOutput,
  type WmViews,
  type ViewportMetrics,
} from '../../wm'
import {
  observeDesktop,
  type DesktopDocument,
  type SecondaryDesktopDocument,
} from '../desktop-document'
import { DesktopClock } from './frame-clock'

export interface DesktopOutput {
  readonly id: string
  readonly name: string
  readonly stage: HTMLElement
  readonly lifetime: AbortSignal
  current(): boolean
}

function cssPx(value: string): number {
  const px = Number.parseFloat(value)
  return Number.isFinite(px) ? Math.max(0, px) : 0
}

/** The stage's padding is the part of it the screen keeps (the home indicator, notches). */
export function measureViewport(
  stage: HTMLElement,
  coarsePointer = false,
  footer?: WmParts['footer'],
): ViewportMetrics {
  const view = stage.ownerDocument.defaultView!
  const rect = stage.getBoundingClientRect()
  const style = view.getComputedStyle(stage)
  // Focusing a terminal trades stage space for the shortcut row without resizing the desktop.
  const stageHeight = Math.max(1, rect.height || view.innerHeight)
  const keys = footer?.height() ?? 0
  const height = Math.round(stageHeight + keys)
  return {
    width: Math.max(1, Math.round(rect.width || view.innerWidth)),
    height,
    safeTop: cssPx(style.paddingTop),
    safeRight: cssPx(style.paddingRight),
    safeBottom: cssPx(style.paddingBottom),
    safeLeft: cssPx(style.paddingLeft),
    keyboardInsetBottom: height - Math.round(stageHeight),
    scale: Math.max(1, view.devicePixelRatio || 1),
    coarsePointer,
  }
}

/** Returning to a browser window can leave its textarea active without another focusin. */
export function followDesktopFocus(
  output: DesktopOutput,
  signal: AbortSignal,
  engine: WmEngine,
  views: WmViews,
) {
  const doc = output.stage.ownerDocument
  const resume = () => {
    if (!doc.hasFocus() || !output.current() || engine.focusedId === null) return
    const id = engine.frame.get().outputs.get(output.id)?.recentIds[0]
    if (!id || engine.focusedId === id) return
    const mount = views.mountOf(id)
    if (mount && !mount.inert && mount.contains(doc.activeElement))
      engine.run([{ kind: WmCommandKind.Focus, id }])
  }
  doc.defaultView!.addEventListener('focus', resume, { signal })
}

interface Crossing {
  readonly owner: AbortController
  readonly observer: DesktopDocument
}

export class DesktopOutputs {
  readonly main: DesktopOutput
  readonly clock: DesktopClock
  readonly #others = new Map<string, { output: DesktopOutput; child: SecondaryDesktopDocument }>()
  #crossing?: Crossing
  #next = 2

  constructor(stage: HTMLElement, lifetime: AbortSignal) {
    this.main = {
      stage,
      lifetime,
      id: MAIN_OUTPUT,
      name: 'Main desktop',
      current: () =>
        !lifetime.aborted &&
        stage.isConnected &&
        (!this.#crossing || Boolean(this.#crossing.observer.read())),
    }
    this.clock = new DesktopClock(stage.ownerDocument)
  }

  get(id: string): DesktopOutput | undefined {
    if (id === MAIN_OUTPUT) return this.main
    return this.#others.get(id)?.output
  }

  read(id: string) {
    if (id === MAIN_OUTPUT) return this.#crossing?.observer.read()
    return this.#others.get(id)?.child.read()
  }

  attach(
    child: SecondaryDesktopDocument,
    engine: WmEngine,
    views: WmViews,
    parts: WmParts,
    retire: (output: DesktopOutput) => void,
  ) {
    const { stage, controls, lifetime } = child
    lifetime.throwIfAborted()
    const ordinal = this.#next++
    const id = 'desktop-' + ordinal
    const output: DesktopOutput = {
      id,
      name: 'Desktop ' + ordinal,
      stage,
      lifetime,
      current: () => this.#others.get(id)?.child === child && Boolean(child.read()),
    }
    const viewport = measureViewport(stage)
    const binding = new AbortController()
    let root: WmOutput | undefined
    lifetime.addEventListener(
      'abort',
      () => {
        this.#others.delete(id)
        if (!this.#others.size) this.#stopCrossing()
        // Removing a focused ancestor during pagehide crashes WebKit. End the sensors
        // and release the reservation, leaving this document's nodes to the browser.
        try {
          root?.retireDocument()
        } finally {
          binding.abort()
          retire(output)
        }
      },
      { once: true },
    )
    engine.run([{ kind: WmCommandKind.AttachOutput, id, viewport }])
    root = views.attachOutput(id, stage, binding.signal)
    const keys = root.present(
      {
        ...parts,
        inputRoots: [controls],
        pageKeys: true,
        footer: { height: () => 0, picture: () => null, cover() {} },
      },
      binding.signal,
    )
    lifetime.throwIfAborted()
    this.#crossing ??= this.#observeMain(engine, views)
    this.#others.set(id, { child, output })
    this.clock.watch(child.document, lifetime)
    followDesktopFocus(output, lifetime, engine, views)
    const fit = () => {
      if (!output.current()) return
      engine.run([
        { kind: WmCommandKind.SetViewport, output: id, viewport: measureViewport(stage) },
      ])
      engine.frame.flush()
    }
    const view = child.document.defaultView!
    const resize = new view.ResizeObserver(fit)
    resize.observe(stage)
    lifetime.addEventListener('abort', () => resize.disconnect(), { once: true })
    let scale = viewport.scale
    child.subscribe(({ backingDpr }) => {
      if (backingDpr === scale) return
      scale = backingDpr
      engine.afterRun(fit)
    }, lifetime)
    return { output, keys, main: this.#crossing.observer, fit }
  }

  #observeMain(engine: WmEngine, views: WmViews): Crossing {
    const owner = new AbortController()
    const observer = observeDesktop(this.main.stage, owner.signal)
    followDesktopFocus(this.main, observer.lifetime, engine, views)
    return { owner, observer }
  }

  #stopCrossing(): void {
    const crossing = this.#crossing
    this.#crossing = undefined
    crossing?.owner.abort()
  }
}
