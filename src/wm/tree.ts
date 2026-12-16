import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_VIEWPORT,
  DEFAULT_WINDOW_STATE,
  WmEventKind,
  type ResizeEdgeValue,
  type ViewportMetrics,
  type WindowConstraints,
  type WindowEntry,
  type WindowKindValue,
  type WindowManagerModule,
  type WindowPlacementReport,
  type WindowStateFlagValue,
  type WindowStateSet,
  type WmHost,
  type WmHostEvent,
  type WmSnapshot,
  type WindowTreeCallbacks,
} from './contract'

export interface AddWindowOptions<TMount> {
  readonly id: string
  readonly kind: WindowKindValue
  readonly mount: TMount
  readonly parentId?: string | null
  readonly title?: string
  readonly appId?: string
  readonly constraints?: Partial<WindowConstraints>
  readonly preferredWidth?: number
  readonly preferredHeight?: number
  readonly requestedState?: Partial<WindowStateSet>
  readonly focus?: boolean
}

export interface UpdateWindowOptions {
  readonly parentId?: string | null
  readonly title?: string
  readonly appId?: string
  readonly constraints?: Partial<WindowConstraints>
  readonly preferredWidth?: number
  readonly preferredHeight?: number
  readonly requestedState?: Partial<WindowStateSet>
  readonly appliedState?: Partial<WindowStateSet>
}

interface LastConfigure {
  readonly width: number
  readonly height: number
  readonly statesKey: string
}

function mergeConstraints(
  existing: WindowConstraints,
  patch: Partial<WindowConstraints> | undefined,
): WindowConstraints {
  if (!patch) return existing
  const minWidth = patch.minWidth ?? existing.minWidth
  const minHeight = patch.minHeight ?? existing.minHeight
  const maxWidth = patch.maxWidth ?? existing.maxWidth
  const maxHeight = patch.maxHeight ?? existing.maxHeight
  if (
    minWidth === existing.minWidth &&
    minHeight === existing.minHeight &&
    maxWidth === existing.maxWidth &&
    maxHeight === existing.maxHeight
  ) {
    return existing
  }
  return { minWidth, minHeight, maxWidth, maxHeight }
}

function mergeWindowState(
  existing: WindowStateSet,
  patch: Partial<WindowStateSet> | undefined,
): WindowStateSet {
  if (!patch) return existing
  const maximized = patch.maximized ?? existing.maximized
  const fullscreen = patch.fullscreen ?? existing.fullscreen
  const minimized = patch.minimized ?? existing.minimized
  if (
    maximized === existing.maximized &&
    fullscreen === existing.fullscreen &&
    minimized === existing.minimized
  ) {
    return existing
  }
  return { maximized, fullscreen, minimized }
}

export class WindowTree<TMount = HTMLElement> implements WmHost<TMount> {
  readonly #callbacks: WindowTreeCallbacks
  readonly #entries = new Map<string, WindowEntry<TMount>>()
  readonly #lastConfigure = new Map<string, LastConfigure>()
  readonly #listeners = new Set<(event: WmHostEvent<TMount>) => void>()
  #focusedId: string | null = null
  #viewport: ViewportMetrics
  #placements: readonly WindowPlacementReport[] = []
  #activeManager: WindowManagerModule<TMount> | null = null
  #activeManagerAbort: AbortController | null = null
  #activeManagerName: string | null = null

  constructor(callbacks: WindowTreeCallbacks = {}, viewport: Partial<ViewportMetrics> = {}) {
    this.#callbacks = callbacks
    this.#viewport = { ...DEFAULT_VIEWPORT, ...viewport }
  }

  get focusedId(): string | null {
    return this.#focusedId
  }

  get activeManagerName(): string | null {
    return this.#activeManagerName
  }

  get placements(): readonly WindowPlacementReport[] {
    return this.#placements
  }

  getEntry(id: string): WindowEntry<TMount> | undefined {
    return this.#entries.get(id)
  }

  addWindow(options: AddWindowOptions<TMount>): WindowEntry<TMount> {
    if (this.#entries.has(options.id)) {
      throw new Error(`window ${options.id} already exists`)
    }
    const shouldFocus = options.focus !== false
    const entry: WindowEntry<TMount> = {
      id: options.id,
      kind: options.kind,
      parentId: options.parentId ?? null,
      title: options.title ?? '',
      appId: options.appId ?? '',
      constraints: { ...DEFAULT_CONSTRAINTS, ...options.constraints },
      preferredWidth: options.preferredWidth ?? 0,
      preferredHeight: options.preferredHeight ?? 0,
      requestedState: { ...DEFAULT_WINDOW_STATE, ...options.requestedState },
      appliedState: { ...DEFAULT_WINDOW_STATE },
      focused: false,
      mount: options.mount,
    }
    this.#entries.set(entry.id, entry)
    this.#emit({ kind: WmEventKind.Add, entry })
    if (shouldFocus) {
      this.focus(entry.id)
    }
    return this.#entries.get(entry.id)!
  }

  updateWindow(id: string, patch: UpdateWindowOptions): WindowEntry<TMount> | undefined {
    const existing = this.#entries.get(id)
    if (!existing) return undefined
    const parentId = patch.parentId !== undefined ? patch.parentId : existing.parentId
    const title = patch.title ?? existing.title
    const appId = patch.appId ?? existing.appId
    const constraints = mergeConstraints(existing.constraints, patch.constraints)
    const preferredWidth = patch.preferredWidth ?? existing.preferredWidth
    const preferredHeight = patch.preferredHeight ?? existing.preferredHeight
    const requestedState = mergeWindowState(existing.requestedState, patch.requestedState)
    const appliedState = mergeWindowState(existing.appliedState, patch.appliedState)

    if (
      parentId === existing.parentId &&
      title === existing.title &&
      appId === existing.appId &&
      constraints === existing.constraints &&
      preferredWidth === existing.preferredWidth &&
      preferredHeight === existing.preferredHeight &&
      requestedState === existing.requestedState &&
      appliedState === existing.appliedState
    ) {
      return existing
    }

    const next: WindowEntry<TMount> = {
      ...existing,
      parentId,
      title,
      appId,
      constraints,
      preferredWidth,
      preferredHeight,
      requestedState,
      appliedState,
    }
    this.#entries.set(id, next)
    this.#emit({ kind: WmEventKind.Change, entry: next })
    return next
  }

  removeWindow(id: string): boolean {
    if (!this.#entries.delete(id)) return false
    this.#lastConfigure.delete(id)
    this.#emit({ kind: WmEventKind.Remove, id })
    if (this.#focusedId === id) {
      const remaining = Array.from(this.#entries.keys())
      const fallback = remaining.length > 0 ? remaining[remaining.length - 1]! : null
      this.#setFocus(fallback)
    }
    return true
  }

  updateViewport(patch: Partial<ViewportMetrics>): void {
    this.#viewport = { ...this.#viewport, ...patch }
    this.#emit({ kind: WmEventKind.Viewport, viewport: this.#viewport })
  }

  swapManager(manager: WindowManagerModule<TMount>, root: TMount): void {
    const doc = typeof document !== 'undefined' ? document : null
    const prevActive =
      typeof HTMLElement !== 'undefined' && doc?.activeElement instanceof HTMLElement
        ? doc.activeElement
        : null
    this.detachManager()
    const controller = new AbortController()
    this.#activeManager = manager
    this.#activeManagerAbort = controller
    this.#activeManagerName = manager.name
    manager.attach(this, root, controller.signal)
    if (prevActive && prevActive.isConnected && doc && doc.activeElement !== prevActive) {
      prevActive.focus({ preventScroll: true })
    }
  }

  beginInteractiveMove(id: string, clientX: number, clientY: number): void {
    this.#activeManager?.beginMove?.(id, clientX, clientY)
  }

  beginInteractiveResize(
    id: string,
    edge: ResizeEdgeValue,
    clientX: number,
    clientY: number,
  ): void {
    this.#activeManager?.beginResize?.(id, edge, clientX, clientY)
  }

  detachManager(): void {
    if (this.#activeManagerAbort) {
      this.#activeManagerAbort.abort()
      this.#activeManagerAbort = null
      this.#activeManager = null
      this.#activeManagerName = null
    }
  }

  snapshot(): WmSnapshot<TMount> {
    return {
      windows: Array.from(this.#entries.values()),
      focusedId: this.#focusedId,
      viewport: this.#viewport,
    }
  }

  subscribe(listener: (event: WmHostEvent<TMount>) => void, signal: AbortSignal): void {
    if (signal.aborted) return
    this.#listeners.add(listener)
    signal.addEventListener(
      'abort',
      () => {
        this.#listeners.delete(listener)
      },
      { once: true },
    )
  }

  configure(
    id: string,
    width: number,
    height: number,
    states: readonly WindowStateFlagValue[],
  ): void {
    if (!this.#entries.has(id)) return
    const roundedW = Math.max(0, Math.round(width))
    const roundedH = Math.max(0, Math.round(height))
    const statesKey = states.toSorted((a, b) => a - b).join(',')
    const prev = this.#lastConfigure.get(id)
    if (
      prev &&
      prev.width === roundedW &&
      prev.height === roundedH &&
      prev.statesKey === statesKey
    ) {
      return
    }
    this.#lastConfigure.set(id, { width: roundedW, height: roundedH, statesKey })
    this.#callbacks.onConfigure?.(id, roundedW, roundedH, states)
  }

  focus(id: string): void {
    if (!this.#entries.has(id)) return
    if (this.#focusedId === id) {
      this.#callbacks.onFocusRefreshed?.(id)
      return
    }
    this.#setFocus(id)
  }

  close(id: string): void {
    if (!this.#entries.has(id)) return
    this.#callbacks.onCloseRequested?.(id)
  }

  forceQuit(id: string): void {
    if (!this.#entries.has(id)) return
    this.#callbacks.onForceQuitRequested?.(id)
  }

  newTerminal(): void {
    this.#callbacks.onNewTerminal?.()
  }

  reportLayout(placements: readonly WindowPlacementReport[]): void {
    this.#placements = placements.slice()
    this.#callbacks.onLayoutReported?.(this.#placements)
  }

  dispose(): void {
    this.detachManager()
    this.#listeners.clear()
    this.#entries.clear()
    this.#lastConfigure.clear()
    this.#focusedId = null
    this.#placements = []
  }

  #setFocus(nextId: string | null): void {
    if (this.#focusedId === nextId) return
    const prevId = this.#focusedId
    this.#focusedId = nextId
    if (prevId !== null) {
      const prev = this.#entries.get(prevId)
      if (prev && prev.focused) {
        const updated = { ...prev, focused: false }
        this.#entries.set(prevId, updated)
        this.#emit({ kind: WmEventKind.Change, entry: updated })
      }
    }
    if (nextId !== null) {
      const next = this.#entries.get(nextId)
      if (next && !next.focused) {
        const updated = { ...next, focused: true }
        this.#entries.set(nextId, updated)
        this.#emit({ kind: WmEventKind.Change, entry: updated })
      }
    }
    this.#emit({ kind: WmEventKind.Focus, focusedId: nextId })
    this.#callbacks.onFocusChanged?.(nextId)
  }

  #emit(event: WmHostEvent<TMount>): void {
    for (const listener of Array.from(this.#listeners)) {
      listener(event)
    }
  }
}
