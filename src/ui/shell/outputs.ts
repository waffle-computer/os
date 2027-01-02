import {
  MAIN_OUTPUT,
  Presentation,
  WmCommandKind,
  type Size,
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

export interface OutputRetirementFallback {
  /** Runs in a deferred task on Main after the single `DetachOutput`. */
  readonly fallback?: () => void
  /** Restores eligible focus after every surviving root has refreshed on Main. */
  readonly restoreFocus?: (focusedId: string) => void
}

export interface OutputRetirementParticipant {
  /**
   * Synchronous Phase 1 during output abort / pagehide (before WM view/consumer disposers):
   * freeze in-flight transfers, retire routes, and unregister mounts on `output` without
   * removing or blurring any focused DOM subtree in the dying document.
   */
  retire(output: DesktopOutput): OutputRetirementFallback | (() => void) | void
}

export interface DesktopAttachment {
  readonly id: string
  readonly overlayRoot: HTMLElement
  readonly area: Size
  readonly lifetime: AbortSignal
  onResize(listener: (area: Size) => void, signal: AbortSignal): void
}

interface PendingFallback extends OutputRetirementFallback {
  readonly participant: OutputRetirementParticipant
}

interface AttachedSecondary {
  readonly output: DesktopOutput
  readonly child: SecondaryDesktopDocument
  readonly attachment: DesktopAttachment
}

const DESKTOP_ID_PREFIX = 'desktop-'
const DESKTOP_NAME_PREFIX = 'Desktop '

function cssPx(value: string): number {
  const px = Number.parseFloat(value)
  return Number.isFinite(px) ? Math.max(0, px) : 0
}

function positiveSize(primary: number | undefined, fallback: number): number {
  if (primary && primary > 0) return Math.round(primary)
  if (fallback > 0) return Math.round(fallback)
  return 1
}

function documentArea(stage: HTMLElement): Size {
  const view = stage.ownerDocument.defaultView
  const rect = stage.getBoundingClientRect()
  return {
    width: positiveSize(view?.innerWidth, rect.width),
    height: positiveSize(view?.innerHeight, rect.height),
  }
}

/** True when `windowId` is the front window of a windowed `outputId`. */
export function isSelectedOnOutput(
  engine: Pick<WmEngine, 'frame'>,
  outputId: string,
  windowId: string,
): boolean {
  const current = engine.frame.get().outputs.get(outputId)
  return current?.presentation === Presentation.Windows && current.recentIds[0] === windowId
}

/** True when `views` still holds `expected` as the active mount registration for `windowId`. */
export function hasExpectedMount(
  views: Pick<WmViews, 'mountOf'>,
  windowId: string,
  expected: HTMLElement,
): boolean {
  return views.mountOf(windowId) === expected
}

/** Schedules a task on the surviving opener outside `pagehide` and its microtasks. */
function scheduleMainTask(lifetime: AbortSignal, run: () => void): void {
  if (lifetime.aborted) return
  const channel = new MessageChannel()
  let settled = false
  const close = () => {
    if (settled) return
    settled = true
    lifetime.removeEventListener('abort', close)
    channel.port1.onmessage = null
    channel.port1.close()
    channel.port2.close()
  }
  lifetime.addEventListener('abort', close, { once: true })
  channel.port1.onmessage = () => {
    if (settled) return
    close()
    if (!lifetime.aborted) run()
  }
  channel.port2.postMessage(null)
}

function normalizeFallback(
  result: OutputRetirementFallback | (() => void) | void,
): OutputRetirementFallback | null {
  if (!result) return null
  if (typeof result === 'function') return { fallback: result }
  if (!result.fallback && !result.restoreFocus) return null
  return result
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
      views.runUserCommands([{ kind: WmCommandKind.Focus, id }])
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
  readonly #others = new Map<string, AttachedSecondary>()
  readonly #participants = new Set<OutputRetirementParticipant>()
  readonly #desktopListeners = new Set<(desktop: DesktopAttachment) => void>()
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

  /** Registers a client owner to participate in grouped multi-output retirement. */
  registerRetirement(participant: OutputRetirementParticipant, signal?: AbortSignal): () => void {
    if (signal?.aborted) return () => {}
    this.#participants.add(participant)
    const unregister = () => {
      this.#participants.delete(participant)
      signal?.removeEventListener('abort', unregister)
    }
    signal?.addEventListener('abort', unregister, { once: true })
    return unregister
  }

  /** Observes attached secondary desktop documents (including any already attached). */
  observeDesktops(listener: (desktop: DesktopAttachment) => void, signal: AbortSignal): void {
    if (signal.aborted) return
    const notify = (desktop: DesktopAttachment) => {
      if (!signal.aborted) listener(desktop)
    }
    this.#desktopListeners.add(notify)
    signal.addEventListener('abort', () => this.#desktopListeners.delete(notify), { once: true })
    for (const entry of Array.from(this.#others.values())) {
      if (signal.aborted) return
      if (entry.output.current()) notify(entry.attachment)
    }
  }

  attach(child: SecondaryDesktopDocument, engine: WmEngine, views: WmViews, parts: WmParts) {
    const { stage, controls, lifetime } = child
    lifetime.throwIfAborted()
    const ordinal = this.#next++
    const id = DESKTOP_ID_PREFIX + ordinal
    const output: DesktopOutput = {
      id,
      name: DESKTOP_NAME_PREFIX + ordinal,
      stage,
      lifetime,
      current: () => this.#others.get(id)?.child === child && Boolean(child.read()),
    }
    const resizeListeners = new Set<(area: Size) => void>()
    const attachment: DesktopAttachment = {
      id,
      overlayRoot: stage.parentElement ?? stage,
      get area() {
        return documentArea(stage)
      },
      lifetime,
      onResize(listener, stop) {
        if (stop.aborted || lifetime.aborted) return
        const notify = (area: Size) => {
          if (!stop.aborted && !lifetime.aborted) listener(area)
        }
        resizeListeners.add(notify)
        stop.addEventListener('abort', () => resizeListeners.delete(notify), {
          once: true,
          signal: lifetime,
        })
      },
    }
    const viewport = measureViewport(stage)
    const binding = new AbortController()
    let root: WmOutput | undefined
    lifetime.addEventListener(
      'abort',
      () => {
        this.#handleAbort(
          id,
          output,
          engine,
          () => root?.retireDocument(),
          binding,
          resizeListeners,
        )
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
    this.#others.set(id, { child, output, attachment })
    this.clock.watch(child.document, lifetime)
    followDesktopFocus(output, lifetime, engine, views)
    const fit = () => {
      if (!output.current()) return
      engine.run([
        { kind: WmCommandKind.SetViewport, output: id, viewport: measureViewport(stage) },
      ])
      engine.frame.flush()
      this.#notifyResize(output, stage, resizeListeners)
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
    for (const listener of Array.from(this.#desktopListeners)) {
      if (!output.current()) break
      listener(attachment)
    }
    return { output, keys, main: this.#crossing.observer, fit }
  }

  #notifyResize(
    output: DesktopOutput,
    stage: HTMLElement,
    listeners: ReadonlySet<(area: Size) => void>,
  ): void {
    if (!listeners.size) return
    const area = documentArea(stage)
    for (const notify of Array.from(listeners)) {
      if (!output.current()) return
      notify(area)
    }
  }

  #handleAbort(
    id: string,
    output: DesktopOutput,
    engine: WmEngine,
    retireView: () => void,
    binding: AbortController,
    resizeListeners: Set<(area: Size) => void>,
  ): void {
    this.#others.delete(id)
    resizeListeners.clear()
    if (!this.#others.size) this.#stopCrossing()
    const errors = createErrorCapture()
    // Phase 1 (synchronous, before view/consumer disposers): invalidate reservations and retire
    // registrations without removing or blurring a focused subtree in a dying WebKit document.
    const fallbacks = this.#freezeParticipants(output, errors.capture)
    // Removing a focused ancestor during pagehide crashes WebKit. End the sensors
    // and release the reservation, leaving this document's nodes to the browser.
    runSafely(retireView, errors.capture)
    runSafely(() => binding.abort(), errors.capture)
    // Phase 2 (outside pagehide and its microtasks on surviving Main): one DetachOutput
    // preserving mixed-client recency, then grouped fallback and post-refresh focus restore.
    scheduleMainTask(this.main.lifetime, () => this.#completeRetirement(id, engine, fallbacks))
    errors.rethrow()
  }

  #freezeParticipants(output: DesktopOutput, capture: (error: unknown) => void): PendingFallback[] {
    const fallbacks: PendingFallback[] = []
    for (const participant of Array.from(this.#participants)) {
      const entry = freezeParticipant(participant, output, capture)
      if (entry) fallbacks.push(entry)
    }
    return fallbacks
  }

  #completeRetirement(id: string, engine: WmEngine, fallbacks: readonly PendingFallback[]): void {
    if (!this.main.current()) return
    engine.afterRun(() => this.#detachAndRecover(id, engine, fallbacks))
  }

  #detachAndRecover(id: string, engine: WmEngine, fallbacks: readonly PendingFallback[]): void {
    if (!this.main.current()) return
    const retiringIds = windowsOnOutput(engine, id)
    engine.run([{ kind: WmCommandKind.DetachOutput, id }])
    engine.frame.flush()
    const errors = createErrorCapture()
    for (const entry of fallbacks) {
      if (!this.main.current()) break
      if (!this.#participants.has(entry.participant) || !entry.fallback) continue
      runSafely(entry.fallback, errors.capture)
    }
    if (this.main.current()) {
      runSafely(() => engine.frame.flush(), errors.capture)
      this.#restoreFocused(engine, fallbacks, retiringIds, errors.capture)
    }
    errors.rethrow()
  }

  #restoreFocused(
    engine: WmEngine,
    fallbacks: readonly PendingFallback[],
    retiringIds: ReadonlySet<string>,
    capture: (error: unknown) => void,
  ): void {
    const focusedId = engine.focusedId
    if (focusedId === null || !retiringIds.has(focusedId)) return
    if (engine.get(focusedId)?.output !== MAIN_OUTPUT) return
    for (const entry of fallbacks) {
      if (!this.main.current() || engine.focusedId !== focusedId) return
      if (engine.get(focusedId)?.output !== MAIN_OUTPUT) return
      if (!this.#participants.has(entry.participant) || !entry.restoreFocus) continue
      const restore = entry.restoreFocus
      runSafely(() => restore(focusedId), capture)
    }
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

function createErrorCapture() {
  let firstError: unknown
  let hasError = false
  return {
    capture(error: unknown): void {
      if (hasError) return
      hasError = true
      firstError = error
    },
    rethrow(): void {
      if (hasError) throw firstError
    },
  }
}

function windowsOnOutput(engine: WmEngine, outputId: string): Set<string> {
  const ids = new Set<string>()
  for (const windowId of engine.windowIds) {
    if (engine.get(windowId)?.output === outputId) ids.add(windowId)
  }
  return ids
}

function runSafely(fn: () => void, capture: (error: unknown) => void): void {
  try {
    fn()
  } catch (error) {
    capture(error)
  }
}

function freezeParticipant(
  participant: OutputRetirementParticipant,
  output: DesktopOutput,
  capture: (error: unknown) => void,
): PendingFallback | null {
  try {
    const normalized = normalizeFallback(participant.retire(output))
    return normalized ? { participant, ...normalized } : null
  } catch (error) {
    capture(error)
    return null
  }
}
