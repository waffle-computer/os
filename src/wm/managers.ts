import {
  LayoutMode,
  ResizeEdge,
  WindowKind,
  WindowStateFlag,
  WmEventKind,
  type LayoutModeValue,
  type ResizeEdgeValue,
  type WindowEntry,
  type WindowManagerModule,
  type WindowPlacementReport,
  type WindowRect,
  type WindowStateFlagValue,
  type WmHost,
  type WmSnapshot,
} from './contract'
import {
  computeMobileLayout,
  computeScrollingColumns,
  computeWorkArea,
  FloatingLayoutState,
  isMobileViewport,
  LayoutConst,
  SCROLL_WIDTH_PRESETS,
  TilingSplitTree,
} from './layouts'

interface FrameNodes {
  readonly frame: HTMLElement
  readonly bar: HTMLElement
  readonly titleEl: HTMLElement
  readonly body: HTMLElement
  readonly mount: HTMLElement
  readonly kind: WindowEntry<HTMLElement>['kind']
}

const PointerType = {
  Touch: 'touch',
} as const

const SwitcherAction = {
  NewTerminal: 'new-terminal',
} as const

function isTouchPointer(event: PointerEvent): boolean {
  return event.pointerType === PointerType.Touch
}

function isNodeTarget(target: EventTarget | null): target is Node {
  if (typeof Node !== 'undefined') return target instanceof Node
  return typeof target === 'object' && target !== null && 'nodeType' in target
}

function isTargetInside(container: HTMLElement, target: EventTarget | null): boolean {
  return isNodeTarget(target) && container.contains(target)
}

function isDirectMountTarget(event: Event, body: HTMLElement, mount: HTMLElement): boolean {
  return event.target === body || event.target === mount
}

function bindFrameFocus(
  frame: HTMLElement,
  bar: HTMLElement,
  closeBtn: HTMLElement,
  body: HTMLElement,
  entry: WindowEntry<HTMLElement>,
  host: WmHost<HTMLElement>,
  signal: AbortSignal,
): void {
  const isTerminal = entry.kind === WindowKind.Terminal

  frame.addEventListener(
    'pointerdown',
    (ev) => {
      if (isTargetInside(closeBtn, ev.target)) return
      // Defer touch focus on terminals so Ghostty owns tap-on-pointerup and touch scrolling.
      if (isTerminal && isTouchPointer(ev)) return
      host.focus(entry.id)
    },
    { signal, capture: true },
  )

  frame.addEventListener(
    'focusin',
    (ev) => {
      if (isTargetInside(closeBtn, ev.target)) return
      if (host.snapshot().focusedId !== entry.id) {
        host.focus(entry.id)
      }
    },
    { signal },
  )

  if (!isTerminal) return

  bar.addEventListener(
    'pointerup',
    (ev) => {
      if (!isTouchPointer(ev) || isTargetInside(closeBtn, ev.target)) return
      host.focus(entry.id)
    },
    { signal },
  )

  body.addEventListener(
    'mousedown',
    (ev) => {
      if (isDirectMountTarget(ev, body, entry.mount)) {
        ev.preventDefault()
      }
    },
    { signal },
  )

  body.addEventListener(
    'click',
    (ev) => {
      if (isDirectMountTarget(ev, body, entry.mount)) {
        host.focus(entry.id)
      }
    },
    { signal },
  )
}

const RESIZE_HANDLES: readonly (readonly [string, ResizeEdgeValue])[] = [
  ['wos-resize-e', ResizeEdge.Right],
  ['wos-resize-s', ResizeEdge.Bottom],
  ['wos-resize-se', ResizeEdge.BottomRight],
  ['wos-resize-w', ResizeEdge.Left],
  ['wos-resize-n', ResizeEdge.Top],
  ['wos-resize-sw', ResizeEdge.BottomLeft],
  ['wos-resize-ne', ResizeEdge.TopRight],
  ['wos-resize-nw', ResizeEdge.TopLeft],
]

function buildWindowFrame(
  doc: Document,
  entry: WindowEntry<HTMLElement>,
  host: WmHost<HTMLElement>,
  signal: AbortSignal,
  onStartDrag?: (event: PointerEvent) => void,
  onStartResize?: (edge: ResizeEdgeValue, event: PointerEvent) => void,
): FrameNodes {
  const isWayland = entry.kind === WindowKind.Wayland
  const frame = doc.createElement('section')
  frame.className = isWayland ? 'wos-win wayland-window' : 'wos-win wos-terminal-window'
  frame.dataset.windowId = entry.id
  frame.dataset.windowKind = entry.kind
  if (entry.appId) frame.dataset.appId = entry.appId

  const bar = doc.createElement('div')
  bar.className = isWayland ? 'wos-win-bar wayland-titlebar' : 'wos-win-bar'
  const titleEl = doc.createElement('span')
  titleEl.className = isWayland ? 'wos-win-title wayland-title' : 'wos-win-title'
  titleEl.textContent = entry.title || entry.appId || entry.id

  const closeBtn = doc.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = isWayland ? 'wos-win-close wayland-close' : 'wos-win-close'
  closeBtn.textContent = '×'
  closeBtn.setAttribute('aria-label', 'Close window')
  closeBtn.addEventListener(
    'pointerdown',
    (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
    },
    { signal },
  )
  closeBtn.addEventListener(
    'click',
    (ev) => {
      ev.stopPropagation()
      host.close(entry.id)
    },
    { signal },
  )

  bar.append(titleEl, closeBtn)
  const body = doc.createElement('div')
  body.className = 'wos-win-body'
  body.append(entry.mount)
  frame.append(bar, body)

  if (onStartResize) {
    for (const [cls, edge] of RESIZE_HANDLES) {
      const handle = doc.createElement('div')
      handle.className = `wos-resize-handle ${cls}`
      handle.addEventListener(
        'mousedown',
        (ev) => {
          ev.preventDefault()
        },
        { signal },
      )
      handle.addEventListener(
        'pointerdown',
        (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          onStartResize(edge, ev)
        },
        { signal },
      )
      frame.append(handle)
    }
  }

  bindFrameFocus(frame, bar, closeBtn, body, entry, host, signal)

  bar.addEventListener(
    'mousedown',
    (ev) => {
      ev.preventDefault()
    },
    { signal },
  )
  bar.addEventListener(
    'pointerdown',
    (ev) => {
      ev.preventDefault()
      onStartDrag?.(ev)
    },
    { signal },
  )

  return { frame, bar, titleEl, body, mount: entry.mount, kind: entry.kind }
}

function applyFrameRect(
  nodes: FrameNodes,
  rect: WindowRect,
  zIndex: number,
  visible: boolean,
  borderless: boolean,
): void {
  nodes.frame.style.left = `${rect.x}px`
  nodes.frame.style.top = `${rect.y}px`
  nodes.frame.style.width = `${rect.width}px`
  nodes.frame.style.height = `${rect.height}px`
  nodes.frame.style.zIndex = String(zIndex)
  nodes.frame.hidden = !visible
  nodes.frame.classList.toggle('is-borderless', borderless)
  nodes.bar.hidden = borderless
}

function detachAllFrames(frames: Map<string, FrameNodes>, container: HTMLElement): void {
  for (const nodes of frames.values()) {
    if (nodes.mount.parentElement === nodes.body) {
      nodes.mount.remove()
    }
    nodes.frame.remove()
  }
  frames.clear()
  container.remove()
}

function createSwitcherButton(
  doc: Document,
  winId: string,
  host: WmHost<HTMLElement>,
  signal: AbortSignal,
): HTMLButtonElement {
  const btn = doc.createElement('button')
  btn.type = 'button'
  btn.className = 'wos-switch-btn'
  btn.dataset.windowId = winId
  btn.addEventListener('click', () => host.focus(winId), { signal })
  return btn
}

function createSwitcherNewTerminalButton(
  doc: Document,
  host: WmHost<HTMLElement>,
  signal: AbortSignal,
): HTMLButtonElement {
  const btn = doc.createElement('button')
  btn.type = 'button'
  btn.className = 'wos-switch-new-term'
  btn.dataset.action = SwitcherAction.NewTerminal
  btn.textContent = '+ Term'
  btn.addEventListener('click', () => host.newTerminal(), { signal })
  return btn
}

function updateMobileSwitcher(
  doc: Document,
  bar: HTMLElement,
  buttons: Map<string, HTMLButtonElement>,
  newTermBtn: HTMLButtonElement,
  snapshot: WmSnapshot<HTMLElement>,
  activeId: string | null,
  host: WmHost<HTMLElement>,
  signal: AbortSignal,
): void {
  const liveIds = new Set(snapshot.windows.map((win) => win.id))
  for (const [id, btn] of Array.from(buttons.entries())) {
    if (liveIds.has(id)) continue
    btn.remove()
    buttons.delete(id)
  }
  if (snapshot.windows.length <= 1) {
    bar.hidden = true
    return
  }
  bar.hidden = false
  for (let i = 0; i < snapshot.windows.length; i++) {
    const win = snapshot.windows[i]!
    let btn = buttons.get(win.id)
    if (!btn) {
      btn = createSwitcherButton(doc, win.id, host, signal)
      buttons.set(win.id, btn)
    }
    const label = win.title || win.appId || win.id
    if (btn.textContent !== label) btn.textContent = label
    const isActive = win.id === activeId
    if (btn.classList.contains('is-active') !== isActive) {
      btn.classList.toggle('is-active', isActive)
    }
    const ref = bar.children[i] ?? null
    if (ref !== btn) bar.insertBefore(btn, ref)
  }
  if (bar.children[snapshot.windows.length] !== newTermBtn) {
    bar.append(newTermBtn)
  }
}

function configureStatesFor(
  entry: WindowEntry<HTMLElement>,
  baseStates: readonly WindowStateFlagValue[],
  resizing: boolean,
): WindowStateFlagValue[] {
  const states = baseStates.slice()
  if (entry.focused) states.push(WindowStateFlag.Activated)
  if (entry.requestedState.maximized && !states.includes(WindowStateFlag.Maximized)) {
    states.push(WindowStateFlag.Maximized)
  }
  if (entry.requestedState.fullscreen && !states.includes(WindowStateFlag.Fullscreen)) {
    states.push(WindowStateFlag.Fullscreen)
  }
  if (resizing) states.push(WindowStateFlag.Resizing)
  return states
}

interface ManagerStrategy {
  readonly className: string
  readonly allowBorderlessSingleTerminal?: boolean
  onAdd?(entry: WindowEntry<HTMLElement>, snap: WmSnapshot<HTMLElement>, initialSync: boolean): void
  onChange?(entry: WindowEntry<HTMLElement>, snap: WmSnapshot<HTMLElement>): void
  onRemove?(id: string): void
  onFocus?(id: string | null): void
  computeDesktop(snap: WmSnapshot<HTMLElement>): {
    rects: ReadonlyMap<string, WindowRect>
    zOrder: readonly string[]
    states: readonly WindowStateFlagValue[]
    borderlessIds?: ReadonlySet<string>
    resizingId?: string | null
    scrollLeft?: number
    totalWidth?: number
  }
  createDragHandler?(
    id: string,
    host: WmHost<HTMLElement>,
    rerender: () => void,
    signal: AbortSignal,
  ): ((event: PointerEvent) => void) | undefined
  createResizeHandler?(
    id: string,
    host: WmHost<HTMLElement>,
    rerender: () => void,
    signal: AbortSignal,
  ): ((edge: ResizeEdgeValue, event: PointerEvent) => void) | undefined
  beginMove?(
    id: string,
    clientX: number,
    clientY: number,
    host: WmHost<HTMLElement>,
    rerender: () => void,
    signal: AbortSignal,
  ): void
  beginResize?(
    id: string,
    edge: ResizeEdgeValue,
    clientX: number,
    clientY: number,
    host: WmHost<HTMLElement>,
    rerender: () => void,
    signal: AbortSignal,
  ): void
}

function createBaseManager(
  name: LayoutModeValue,
  strategy: ManagerStrategy,
): WindowManagerModule<HTMLElement> {
  let boundHost: WmHost<HTMLElement> | null = null
  let boundRender: (() => void) | null = null
  let boundSignal: AbortSignal | null = null

  return {
    name,
    attach(host, root, signal) {
      boundHost = host
      boundSignal = signal
      const doc = root.ownerDocument
      const layer = doc.createElement('div')
      layer.className = `wos-wm ${strategy.className}`
      layer.dataset.wmMode = name
      const switcher = doc.createElement('div')
      switcher.className = 'wos-mobile-switcher'
      switcher.setAttribute('role', 'tablist')
      switcher.setAttribute('aria-label', 'Open windows')
      switcher.hidden = true
      const newTermBtn = createSwitcherNewTerminalButton(doc, host, signal)
      switcher.append(newTermBtn)
      layer.append(switcher)
      root.append(layer)

      const frames = new Map<string, FrameNodes>()
      const switcherButtons = new Map<string, HTMLButtonElement>()

      const ensureFrames = (snap: WmSnapshot<HTMLElement>) => {
        const initialSync = frames.size === 0
        const liveIds = new Set<string>()
        for (const win of snap.windows) {
          liveIds.add(win.id)
          const existing = frames.get(win.id)
          if (existing) {
            existing.titleEl.textContent = win.title || win.appId || win.id
            if (win.appId) existing.frame.dataset.appId = win.appId
            existing.frame.classList.toggle('is-focused', win.focused)
            strategy.onChange?.(win, snap)
            continue
          }
          strategy.onAdd?.(win, snap, initialSync)
          const drag = strategy.createDragHandler?.(win.id, host, render, signal)
          const resize = strategy.createResizeHandler?.(win.id, host, render, signal)
          const nodes = buildWindowFrame(doc, win, host, signal, drag, resize)
          nodes.frame.classList.toggle('is-focused', win.focused)
          frames.set(win.id, nodes)
          layer.insertBefore(nodes.frame, switcher)
        }
        for (const [id, nodes] of Array.from(frames.entries())) {
          if (liveIds.has(id)) continue
          strategy.onRemove?.(id)
          if (nodes.mount.parentElement === nodes.body) nodes.mount.remove()
          nodes.frame.remove()
          frames.delete(id)
          const btn = switcherButtons.get(id)
          if (btn) {
            btn.remove()
            switcherButtons.delete(id)
          }
        }
      }

      const render = () => {
        const snap = host.snapshot()
        ensureFrames(snap)
        const placements: WindowPlacementReport[] = []

        const singleBorderlessTerminal =
          Boolean(strategy.allowBorderlessSingleTerminal) &&
          snap.windows.length === 1 &&
          snap.windows[0]!.kind === WindowKind.Terminal

        if (singleBorderlessTerminal) {
          const win = snap.windows[0]!
          const nodes = frames.get(win.id)
          const work = computeWorkArea(snap.viewport)
          switcher.hidden = true
          if (nodes) {
            applyFrameRect(nodes, work, 1, true, true)
            placements.push({ id: win.id, rect: work, zIndex: 1, visible: true })
            host.configure(win.id, work.width, work.height, configureStatesFor(win, [], false))
          }
          host.reportLayout(placements)
          return
        }

        if (isMobileViewport(snap.viewport)) {
          const mobile = computeMobileLayout(
            snap.windows.map((w) => w.id),
            snap.focusedId,
            snap.viewport,
          )
          updateMobileSwitcher(
            doc,
            switcher,
            switcherButtons,
            newTermBtn,
            snap,
            mobile.activeId,
            host,
            signal,
          )
          for (const win of snap.windows) {
            const nodes = frames.get(win.id)
            if (!nodes) continue
            const visible = win.id === mobile.activeId
            const borderless = snap.windows.length === 1 && win.kind === WindowKind.Terminal
            applyFrameRect(nodes, mobile.contentRect, visible ? 2 : 1, visible, borderless)
            placements.push({
              id: win.id,
              rect: mobile.contentRect,
              zIndex: visible ? 2 : 1,
              visible,
            })
            const chromeH = borderless ? 0 : LayoutConst.TitleBarHeightPx
            const innerH = Math.max(1, mobile.contentRect.height - chromeH)
            host.configure(
              win.id,
              mobile.contentRect.width,
              innerH,
              configureStatesFor(win, [WindowStateFlag.Maximized], false),
            )
          }
          host.reportLayout(placements)
          return
        }

        switcher.hidden = true
        const layout = strategy.computeDesktop(snap)
        for (let i = 0; i < layout.zOrder.length; i++) {
          const id = layout.zOrder[i]!
          const win = snap.windows.find((w) => w.id === id)
          const nodes = frames.get(id)
          const rect = layout.rects.get(id)
          if (!win || !nodes || !rect) continue
          const borderless = Boolean(layout.borderlessIds?.has(id))
          const zIndex = i + 1
          applyFrameRect(nodes, rect, zIndex, true, borderless)
          placements.push({ id, rect, zIndex, visible: true })
          const chromeH = borderless ? 0 : LayoutConst.TitleBarHeightPx
          const innerH = Math.max(1, rect.height - chromeH)
          const resizing = layout.resizingId === id
          host.configure(
            win.id,
            rect.width,
            innerH,
            configureStatesFor(win, layout.states, resizing),
          )
        }
        if (layout.scrollLeft !== undefined) {
          layer.scrollLeft = layout.scrollLeft
        }
        host.reportLayout(placements)
      }

      boundRender = render

      host.subscribe((event) => {
        if (event.kind === WmEventKind.Remove) strategy.onRemove?.(event.id)
        if (event.kind === WmEventKind.Focus) strategy.onFocus?.(event.focusedId)
        render()
      }, signal)

      signal.addEventListener(
        'abort',
        () => {
          boundHost = null
          boundRender = null
          boundSignal = null
          switcherButtons.clear()
          detachAllFrames(frames, layer)
        },
        { once: true },
      )

      render()
    },
    beginMove(id, clientX, clientY) {
      if (!boundHost || !boundRender || !boundSignal) return
      strategy.beginMove?.(id, clientX, clientY, boundHost, boundRender, boundSignal)
    },
    beginResize(id, edge, clientX, clientY) {
      if (!boundHost || !boundRender || !boundSignal) return
      strategy.beginResize?.(id, edge, clientX, clientY, boundHost, boundRender, boundSignal)
    },
  }
}

interface FrameScheduler {
  readonly request: (callback: () => void) => number
  readonly cancel: (id: number) => void
}

function resolveFrameScheduler(): FrameScheduler | null {
  if (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.cancelAnimationFrame === 'function'
  ) {
    return {
      request: (cb) => window.requestAnimationFrame(cb),
      cancel: (id) => window.cancelAnimationFrame(id),
    }
  }
  if (
    typeof globalThis.requestAnimationFrame === 'function' &&
    typeof globalThis.cancelAnimationFrame === 'function'
  ) {
    return {
      request: (cb) => globalThis.requestAnimationFrame(cb),
      cancel: (id) => globalThis.cancelAnimationFrame(id),
    }
  }
  return null
}

function startCoalescedPointerSession(options: {
  readonly startX: number
  readonly startY: number
  readonly signal: AbortSignal
  readonly onFrame: (dx: number, dy: number) => void
  readonly onFinish: (dx: number, dy: number) => void
  readonly onAbort?: () => void
}): void {
  const { signal, onFrame, onFinish, onAbort } = options
  if (signal.aborted) return
  const scheduler = resolveFrameScheduler()
  let lastX = options.startX
  let lastY = options.startY
  let pendingDx = 0
  let pendingDy = 0
  let rafId: number | null = null
  let ended = false

  const cancelPendingFrame = () => {
    if (rafId === null) return
    scheduler?.cancel(rafId)
    rafId = null
  }

  const detach = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', handleAbort)
    signal.removeEventListener('abort', handleAbort)
  }

  const flushFrame = () => {
    rafId = null
    if (ended || signal.aborted) return
    if (pendingDx === 0 && pendingDy === 0) return
    const dx = pendingDx
    const dy = pendingDy
    pendingDx = 0
    pendingDy = 0
    onFrame(dx, dy)
  }

  const onMove = (moveEvent: PointerEvent) => {
    if (ended || signal.aborted) return
    pendingDx += moveEvent.clientX - lastX
    pendingDy += moveEvent.clientY - lastY
    lastX = moveEvent.clientX
    lastY = moveEvent.clientY
    if (!scheduler) {
      flushFrame()
      return
    }
    if (rafId !== null) return
    rafId = scheduler.request(flushFrame)
  }

  const onUp = () => {
    if (ended) return
    ended = true
    cancelPendingFrame()
    detach()
    const dx = pendingDx
    const dy = pendingDy
    pendingDx = 0
    pendingDy = 0
    onFinish(dx, dy)
  }

  const handleAbort = () => {
    if (ended) return
    ended = true
    cancelPendingFrame()
    pendingDx = 0
    pendingDy = 0
    detach()
    onAbort?.()
  }

  window.addEventListener('pointermove', onMove, { signal })
  window.addEventListener('pointerup', onUp, { signal })
  window.addEventListener('pointercancel', handleAbort, { signal })
  signal.addEventListener('abort', handleAbort, { once: true })
}

export function createFloatingWindowManager(): WindowManagerModule<HTMLElement> {
  const floating = new FloatingLayoutState()
  const userPositioned = new Set<string>()
  const primaryTerminalId = 'terminal-1'
  let resizingId: string | null = null

  const startMoveSession = (
    id: string,
    startX: number,
    startY: number,
    host: WmHost<HTMLElement>,
    rerender: () => void,
    signal: AbortSignal,
  ) => {
    userPositioned.add(id)
    const applyMove = (dx: number, dy: number) => {
      floating.move(id, dx, dy, computeWorkArea(host.snapshot().viewport))
      rerender()
    }
    startCoalescedPointerSession({
      startX,
      startY,
      signal,
      onFrame: applyMove,
      onFinish: (dx, dy) => {
        if (dx !== 0 || dy !== 0) applyMove(dx, dy)
      },
    })
  }

  const startResizeSession = (
    id: string,
    edge: ResizeEdgeValue,
    startX: number,
    startY: number,
    host: WmHost<HTMLElement>,
    rerender: () => void,
    signal: AbortSignal,
  ) => {
    resizingId = id
    userPositioned.add(id)
    rerender()
    const applyResize = (dx: number, dy: number) => {
      const entry = host.snapshot().windows.find((w) => w.id === id)
      if (!entry) return false
      floating.resize(id, edge, dx, dy, entry.constraints)
      return true
    }
    startCoalescedPointerSession({
      startX,
      startY,
      signal,
      onFrame: (dx, dy) => {
        if (applyResize(dx, dy)) rerender()
      },
      onFinish: (dx, dy) => {
        resizingId = null
        if (dx !== 0 || dy !== 0) applyResize(dx, dy)
        rerender()
      },
      onAbort: () => {
        if (resizingId !== id) return
        resizingId = null
        if (!signal.aborted) rerender()
      },
    })
  }

  const preferredFor = (entry: WindowEntry<HTMLElement>) => {
    if (entry.id === primaryTerminalId) {
      return { width: 0, height: 0, fullWorkArea: true }
    }
    if (entry.preferredWidth > 0 && entry.preferredHeight > 0) {
      return {
        width: entry.preferredWidth,
        height: entry.preferredHeight + LayoutConst.TitleBarHeightPx,
      }
    }
    return undefined
  }

  return createBaseManager(LayoutMode.Floating, {
    className: 'wos-wm-floating',
    allowBorderlessSingleTerminal: true,
    onAdd(entry, snap) {
      floating.ensureWindow(
        entry.id,
        computeWorkArea(snap.viewport),
        entry.constraints,
        preferredFor(entry),
      )
    },
    onChange(entry) {
      if (
        entry.kind === WindowKind.Wayland &&
        !userPositioned.has(entry.id) &&
        entry.preferredWidth > 0 &&
        entry.preferredHeight > 0
      ) {
        floating.followPreferred(
          entry.id,
          {
            width: entry.preferredWidth,
            height: entry.preferredHeight + LayoutConst.TitleBarHeightPx,
          },
          entry.constraints,
        )
      }
    },
    onRemove(id) {
      floating.remove(id)
      userPositioned.delete(id)
      if (resizingId === id) resizingId = null
    },
    onFocus(id) {
      if (id && id !== primaryTerminalId) floating.raise(id)
    },
    computeDesktop(snap) {
      const work = computeWorkArea(snap.viewport)
      const rects = new Map<string, WindowRect>()
      const borderlessIds = new Set<string>()
      const hasWayland = snap.windows.some((w) => w.kind === WindowKind.Wayland)
      const terminalCount = snap.windows.filter((w) => w.kind === WindowKind.Terminal).length

      for (const win of snap.windows) {
        if (win.requestedState.maximized || win.requestedState.fullscreen) {
          rects.set(win.id, work)
          if (win.requestedState.fullscreen) borderlessIds.add(win.id)
          continue
        }
        if (win.id === primaryTerminalId && !userPositioned.has(win.id)) {
          floating.setRect(win.id, work)
          rects.set(win.id, work)
          // Keep primary terminal borderless behind floating Wayland windows so (10,10) stays directly clickable.
          if (hasWayland && terminalCount === 1) borderlessIds.add(win.id)
          continue
        }
        rects.set(win.id, floating.ensureWindow(win.id, work, win.constraints, preferredFor(win)))
      }
      return { rects, zOrder: floating.getZOrder(), states: [], borderlessIds, resizingId }
    },
    createDragHandler(id, host, rerender, signal) {
      return (startEvent: PointerEvent) => {
        if (startEvent.button !== 0) return
        startMoveSession(id, startEvent.clientX, startEvent.clientY, host, rerender, signal)
      }
    },
    createResizeHandler(id, host, rerender, signal) {
      return (edge, startEvent) => {
        if (startEvent.button !== 0) return
        startResizeSession(id, edge, startEvent.clientX, startEvent.clientY, host, rerender, signal)
      }
    },
    beginMove: startMoveSession,
    beginResize: startResizeSession,
  })
}

export function createScrollingWindowManager(): WindowManagerModule<HTMLElement> {
  const widthFractions = new Map<string, number>()
  return createBaseManager(LayoutMode.Scrolling, {
    className: 'wos-wm-scrolling',
    onAdd(entry) {
      if (!widthFractions.has(entry.id)) {
        widthFractions.set(entry.id, SCROLL_WIDTH_PRESETS[1])
      }
    },
    onRemove(id) {
      widthFractions.delete(id)
    },
    computeDesktop(snap) {
      const ids = snap.windows.map((w) => w.id)
      const result = computeScrollingColumns(
        ids,
        snap.focusedId,
        computeWorkArea(snap.viewport),
        widthFractions,
      )
      return {
        rects: result.rects,
        zOrder: ids,
        states: [WindowStateFlag.TiledTop, WindowStateFlag.TiledBottom],
        scrollLeft: result.scrollLeftForFocus,
        totalWidth: result.totalWidth,
      }
    },
  })
}

export function createTilingWindowManager(): WindowManagerModule<HTMLElement> {
  const tree = new TilingSplitTree()
  return createBaseManager(LayoutMode.Tiling, {
    className: 'wos-wm-tiling',
    onAdd(entry, snap, initialSync) {
      tree.insert(entry.id, initialSync ? null : snap.focusedId, computeWorkArea(snap.viewport))
    },
    onRemove(id) {
      tree.remove(id)
    },
    computeDesktop(snap) {
      const work = computeWorkArea(snap.viewport)
      const initialPopulate = tree.root === null
      for (const win of snap.windows) {
        if (!tree.contains(win.id)) {
          tree.insert(win.id, initialPopulate ? null : snap.focusedId, work)
        }
      }
      return {
        rects: tree.computeRects(work),
        zOrder: snap.windows.map((w) => w.id),
        states: [
          WindowStateFlag.TiledLeft,
          WindowStateFlag.TiledRight,
          WindowStateFlag.TiledTop,
          WindowStateFlag.TiledBottom,
        ],
      }
    },
  })
}
