import {
  createFloatingWindowManager,
  createScrollingWindowManager,
  createTilingWindowManager,
  isMobileViewport,
  KeyForwardResult,
  LayoutMode,
  matchWmChord,
  WindowKind,
  WindowTree,
  WmChordAction,
  type KeyForwardResultValue,
  type LayoutModeValue,
  type ViewportMetrics,
  type WindowManagerModule,
  type WindowPlacementReport,
  type WindowStateFlagValue,
  type WmChordActionValue,
} from '../wm'

const LAYOUT_ORDER: readonly LayoutModeValue[] = [
  LayoutMode.Floating,
  LayoutMode.Scrolling,
  LayoutMode.Tiling,
]

const LAYOUT_LABELS: Readonly<Record<LayoutModeValue, string>> = {
  [LayoutMode.Floating]: 'Float',
  [LayoutMode.Scrolling]: 'Scroll',
  [LayoutMode.Tiling]: 'Tile',
}

export interface WmShellCallbacks {
  onConfigure(
    id: string,
    width: number,
    height: number,
    states: readonly WindowStateFlagValue[],
  ): void
  onFocusChanged(focusedId: string | null): void
  onFocusRefreshed?(focusedId: string): void
  onCloseRequested(id: string): void
  onLayoutReported(placements: readonly WindowPlacementReport[]): void
  onNewTerminal(): void
  onConfirmClipboard?(): void
  onKeyDown?(event: KeyboardEvent): KeyForwardResultValue
  onKeyUp?(event: KeyboardEvent): boolean
}

export class WmShell {
  readonly tree: WindowTree<HTMLElement>
  readonly #stage: HTMLElement
  readonly #toolbar: HTMLElement
  readonly #copyReadyBtn: HTMLButtonElement
  readonly #layoutButtons = new Map<LayoutModeValue, HTMLButtonElement>()
  readonly #callbacks: WmShellCallbacks
  readonly #abort = new AbortController()
  readonly #consumedChordCodes = new Set<string>()
  #mode: LayoutModeValue = LayoutMode.Floating

  constructor(stage: HTMLElement, overlayRoot: HTMLElement, callbacks: WmShellCallbacks) {
    this.#stage = stage
    this.#callbacks = callbacks

    this.tree = new WindowTree<HTMLElement>(
      {
        onConfigure: (id, width, height, states) =>
          this.#callbacks.onConfigure(id, width, height, states),
        onFocusChanged: (id) => {
          this.#callbacks.onFocusChanged(id)
          this.#syncToolbar()
        },
        onFocusRefreshed: (id) => {
          this.#callbacks.onFocusRefreshed?.(id)
        },
        onCloseRequested: (id) => this.#callbacks.onCloseRequested(id),
        onNewTerminal: () => this.#callbacks.onNewTerminal(),
        onLayoutReported: (placements) => {
          this.#callbacks.onLayoutReported(placements)
          this.#syncToolbar()
        },
      },
      this.#measureViewport(),
    )

    const built = this.#buildToolbar(overlayRoot)
    this.#toolbar = built.bar
    this.#copyReadyBtn = built.copyReadyBtn
    this.setLayout(LayoutMode.Floating)
    this.#bindChords(stage.ownerDocument)
  }

  setPendingClipboard(hasPending: boolean): void {
    this.#copyReadyBtn.hidden = !hasPending
  }

  get mode(): LayoutModeValue {
    return this.#mode
  }

  setLayout(mode: LayoutModeValue): void {
    this.#mode = mode
    this.tree.swapManager(this.#createManager(mode), this.#stage)
    this.#syncToolbar()
  }

  cycleLayout(): LayoutModeValue {
    const idx = LAYOUT_ORDER.indexOf(this.#mode)
    const next = LAYOUT_ORDER[(idx + 1) % LAYOUT_ORDER.length]!
    this.setLayout(next)
    return next
  }

  updateViewport(metrics?: Partial<ViewportMetrics>): void {
    const measured = this.#measureViewport()
    this.tree.updateViewport({ ...measured, ...metrics })
    this.#syncToolbar()
  }

  focusAdjacent(delta: -1 | 1): void {
    const windows = this.tree.snapshot().windows
    if (windows.length <= 1) return
    const current = windows.findIndex((w) => w.id === this.tree.focusedId)
    const nextIndex = current < 0 ? 0 : (current + delta + windows.length) % windows.length
    this.tree.focus(windows[nextIndex]!.id)
  }

  toggleMaximizeFocused(): void {
    const id = this.tree.focusedId
    if (!id) return
    const entry = this.tree.getEntry(id)
    if (!entry) return
    this.tree.updateWindow(id, {
      requestedState: { maximized: !entry.requestedState.maximized },
    })
  }

  dispose(): void {
    this.#abort.abort()
    this.#toolbar.remove()
    this.tree.dispose()
  }

  #createManager(mode: LayoutModeValue): WindowManagerModule<HTMLElement> {
    if (mode === LayoutMode.Scrolling) return createScrollingWindowManager()
    if (mode === LayoutMode.Tiling) return createTilingWindowManager()
    return createFloatingWindowManager()
  }

  #measureViewport(): ViewportMetrics {
    const rect = this.#stage.getBoundingClientRect()
    const width = Math.max(1, Math.round(rect.width || window.innerWidth))
    const height = Math.max(1, Math.round(rect.height || window.innerHeight))
    return {
      width,
      height,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
      keyboardInsetBottom: 0,
      scale: Math.max(1, window.devicePixelRatio || 1),
    }
  }

  #buildToolbar(overlayRoot: HTMLElement): {
    readonly bar: HTMLElement
    readonly copyReadyBtn: HTMLButtonElement
  } {
    const doc = overlayRoot.ownerDocument
    const bar = doc.createElement('div')
    bar.className = 'wos-wm-toolbar'
    bar.setAttribute('role', 'toolbar')
    bar.setAttribute('aria-label', 'Window manager controls')
    bar.hidden = true

    for (const mode of LAYOUT_ORDER) {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'wos-wm-btn'
      btn.dataset.layout = mode
      btn.textContent = LAYOUT_LABELS[mode]
      btn.addEventListener(
        'click',
        () => {
          this.setLayout(mode)
        },
        { signal: this.#abort.signal },
      )
      this.#layoutButtons.set(mode, btn)
      bar.append(btn)
    }

    const newTerm = doc.createElement('button')
    newTerm.type = 'button'
    newTerm.className = 'wos-wm-btn wos-wm-new-term'
    newTerm.dataset.action = WmChordAction.NewTerminal
    newTerm.textContent = '+ Term'
    newTerm.addEventListener(
      'click',
      () => {
        this.#callbacks.onNewTerminal()
      },
      { signal: this.#abort.signal },
    )
    bar.append(newTerm)

    const copyReadyBtn = doc.createElement('button')
    copyReadyBtn.type = 'button'
    copyReadyBtn.className = 'wos-wm-btn wos-wm-copy-ready'
    copyReadyBtn.dataset.action = 'confirm-clipboard'
    copyReadyBtn.textContent = 'Copy ready'
    copyReadyBtn.hidden = true
    copyReadyBtn.addEventListener(
      'click',
      () => {
        this.#callbacks.onConfirmClipboard?.()
      },
      { signal: this.#abort.signal },
    )
    bar.append(copyReadyBtn)
    overlayRoot.append(bar)
    return { bar, copyReadyBtn }
  }

  #syncToolbar(): void {
    const snap = this.tree.snapshot()
    const isSingleConsole =
      snap.windows.length <= 1 &&
      (snap.windows.length === 0 || snap.windows[0]!.kind === WindowKind.Terminal) &&
      this.#mode === LayoutMode.Floating
    const isMobile = isMobileViewport(snap.viewport)
    this.#toolbar.hidden = isSingleConsole || isMobile
    for (const [mode, btn] of this.#layoutButtons.entries()) {
      const active = mode === this.#mode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }

  #bindChords(doc: Document): void {
    const signal = this.#abort.signal
    doc.addEventListener(
      'keydown',
      (event) => {
        const chord = matchWmChord(event)
        if (chord) {
          event.preventDefault()
          event.stopPropagation()
          this.#consumedChordCodes.add(event.code)
          this.#runChord(chord)
          return
        }
        const focused = this.tree.focusedId ? this.tree.getEntry(this.tree.focusedId) : undefined
        if (focused?.kind !== WindowKind.Wayland) return
        const forwarded = this.#callbacks.onKeyDown?.(event) ?? KeyForwardResult.Ignored
        if (forwarded === KeyForwardResult.Ignored) return
        if (forwarded === KeyForwardResult.Consumed) event.preventDefault()
        event.stopPropagation()
      },
      { signal, capture: true },
    )
    doc.addEventListener(
      'keyup',
      (event) => {
        if (this.#consumedChordCodes.delete(event.code)) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        const focused = this.tree.focusedId ? this.tree.getEntry(this.tree.focusedId) : undefined
        if (focused?.kind === WindowKind.Wayland && this.#callbacks.onKeyUp?.(event)) {
          event.preventDefault()
          event.stopPropagation()
        }
      },
      { signal, capture: true },
    )
  }

  #runChord(action: WmChordActionValue): void {
    switch (action) {
      case WmChordAction.NewTerminal:
        this.#callbacks.onNewTerminal()
        return
      case WmChordAction.CloseFocused:
        if (this.tree.focusedId) this.tree.close(this.tree.focusedId)
        return
      case WmChordAction.FocusPrev:
        this.focusAdjacent(-1)
        return
      case WmChordAction.FocusNext:
        this.focusAdjacent(1)
        return
      case WmChordAction.CycleLayout:
        this.cycleLayout()
        return
      case WmChordAction.ToggleMaximize:
        this.toggleMaximizeFocused()
        return
    }
  }
}
