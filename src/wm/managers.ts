import {
  LayoutMode,
  WindowStateFlag,
  WmEventKind,
  type LayoutModeValue,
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
  readonly titleEl: HTMLElement
  readonly body: HTMLElement
  readonly mount: HTMLElement
}

function buildWindowFrame(
  doc: Document,
  entry: WindowEntry<HTMLElement>,
  host: WmHost<HTMLElement>,
  signal: AbortSignal,
  onStartDrag?: (event: PointerEvent) => void,
): FrameNodes {
  const frame = doc.createElement('section')
  frame.className = 'wos-win'
  frame.dataset.windowId = entry.id

  const header = doc.createElement('header')
  header.className = 'wos-win-bar'
  const titleEl = doc.createElement('span')
  titleEl.className = 'wos-win-title'
  titleEl.textContent = entry.title || entry.appId || entry.id

  const closeBtn = doc.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'wos-win-close'
  closeBtn.textContent = '×'
  closeBtn.setAttribute('aria-label', 'Close window')
  closeBtn.addEventListener(
    'click',
    (ev) => {
      ev.stopPropagation()
      host.close(entry.id)
    },
    { signal },
  )

  header.append(titleEl, closeBtn)
  const body = doc.createElement('div')
  body.className = 'wos-win-body'
  body.append(entry.mount)
  frame.append(header, body)

  frame.addEventListener(
    'pointerdown',
    () => {
      host.focus(entry.id)
    },
    { signal, capture: true },
  )

  if (onStartDrag) {
    header.addEventListener('pointerdown', onStartDrag, { signal })
  }

  return { frame, titleEl, body, mount: entry.mount }
}

function applyFrameRect(
  nodes: FrameNodes,
  rect: WindowRect,
  zIndex: number,
  visible: boolean,
): void {
  nodes.frame.style.left = `${rect.x}px`
  nodes.frame.style.top = `${rect.y}px`
  nodes.frame.style.width = `${rect.width}px`
  nodes.frame.style.height = `${rect.height}px`
  nodes.frame.style.zIndex = String(zIndex)
  nodes.frame.hidden = !visible
}

function detachAllFrames(frames: Map<string, FrameNodes>, container: HTMLElement): void {
  for (const nodes of frames.values()) {
    // Preserve entry.mount unharmed before removing wrapper chrome.
    if (nodes.mount.parentElement === nodes.body) {
      nodes.mount.remove()
    }
    nodes.frame.remove()
  }
  frames.clear()
  container.remove()
}

function updateMobileSwitcher(
  doc: Document,
  bar: HTMLElement,
  snapshot: WmSnapshot<HTMLElement>,
  activeId: string | null,
  host: WmHost<HTMLElement>,
): void {
  bar.replaceChildren()
  if (snapshot.windows.length <= 1) {
    bar.hidden = true
    return
  }
  bar.hidden = false
  for (const win of snapshot.windows) {
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = win.id === activeId ? 'wos-switch-btn is-active' : 'wos-switch-btn'
    btn.textContent = win.title || win.appId || win.id
    btn.addEventListener('click', () => host.focus(win.id))
    bar.append(btn)
  }
}

function configureStatesFor(
  entry: WindowEntry<HTMLElement>,
  baseStates: readonly WindowStateFlagValue[],
): WindowStateFlagValue[] {
  const states = baseStates.slice()
  if (entry.focused) states.push(WindowStateFlag.Activated)
  return states
}

function createBaseManager(
  name: LayoutModeValue,
  strategy: {
    readonly className: string
    onAdd?(entry: WindowEntry<HTMLElement>, snap: WmSnapshot<HTMLElement>): void
    onRemove?(id: string): void
    onFocus?(id: string | null): void
    computeDesktop(snap: WmSnapshot<HTMLElement>): {
      rects: ReadonlyMap<string, WindowRect>
      zOrder: readonly string[]
      states: readonly WindowStateFlagValue[]
      scrollLeft?: number
      totalWidth?: number
    }
    createDragHandler?(
      id: string,
      host: WmHost<HTMLElement>,
      rerender: () => void,
    ): ((event: PointerEvent) => void) | undefined
  },
): WindowManagerModule<HTMLElement> {
  return {
    name,
    attach(host, root, signal) {
      const doc = root.ownerDocument
      const layer = doc.createElement('div')
      layer.className = `wos-wm ${strategy.className}`
      const switcher = doc.createElement('nav')
      switcher.className = 'wos-mobile-switcher'
      switcher.hidden = true
      layer.append(switcher)
      root.append(layer)

      const frames = new Map<string, FrameNodes>()

      const ensureFrames = (snap: WmSnapshot<HTMLElement>) => {
        const liveIds = new Set<string>()
        for (const win of snap.windows) {
          liveIds.add(win.id)
          const existing = frames.get(win.id)
          if (existing) {
            existing.titleEl.textContent = win.title || win.appId || win.id
            existing.frame.classList.toggle('is-focused', win.focused)
            continue
          }
          strategy.onAdd?.(win, snap)
          const drag = strategy.createDragHandler?.(win.id, host, render)
          const nodes = buildWindowFrame(doc, win, host, signal, drag)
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
        }
      }

      const render = () => {
        const snap = host.snapshot()
        ensureFrames(snap)
        const placements: WindowPlacementReport[] = []

        if (isMobileViewport(snap.viewport)) {
          const mobile = computeMobileLayout(
            snap.windows.map((w) => w.id),
            snap.focusedId,
            snap.viewport,
          )
          updateMobileSwitcher(doc, switcher, snap, mobile.activeId, host)
          for (const win of snap.windows) {
            const nodes = frames.get(win.id)
            if (!nodes) continue
            const visible = win.id === mobile.activeId
            applyFrameRect(nodes, mobile.contentRect, visible ? 2 : 1, visible)
            placements.push({
              id: win.id,
              rect: mobile.contentRect,
              zIndex: visible ? 2 : 1,
              visible,
            })
            const innerH = Math.max(1, mobile.contentRect.height - LayoutConst.TitleBarHeightPx)
            host.configure(
              win.id,
              mobile.contentRect.width,
              innerH,
              configureStatesFor(win, [WindowStateFlag.Maximized]),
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
          const zIndex = i + 1
          applyFrameRect(nodes, rect, zIndex, true)
          placements.push({ id, rect, zIndex, visible: true })
          const innerH = Math.max(1, rect.height - LayoutConst.TitleBarHeightPx)
          host.configure(win.id, rect.width, innerH, configureStatesFor(win, layout.states))
        }
        if (layout.scrollLeft !== undefined) {
          layer.scrollLeft = layout.scrollLeft
        }
        host.reportLayout(placements)
      }

      host.subscribe((event) => {
        if (event.kind === WmEventKind.Remove) strategy.onRemove?.(event.id)
        if (event.kind === WmEventKind.Focus) strategy.onFocus?.(event.focusedId)
        render()
      }, signal)

      signal.addEventListener(
        'abort',
        () => {
          detachAllFrames(frames, layer)
        },
        { once: true },
      )

      render()
    },
  }
}

export function createFloatingWindowManager(): WindowManagerModule<HTMLElement> {
  const floating = new FloatingLayoutState()
  return createBaseManager(LayoutMode.Floating, {
    className: 'wos-wm-floating',
    onAdd(entry, snap) {
      floating.ensureWindow(entry.id, computeWorkArea(snap.viewport), entry.constraints)
    },
    onRemove(id) {
      floating.remove(id)
    },
    onFocus(id) {
      if (id) floating.raise(id)
    },
    computeDesktop(snap) {
      const work = computeWorkArea(snap.viewport)
      const rects = new Map<string, WindowRect>()
      for (const win of snap.windows) {
        rects.set(win.id, floating.ensureWindow(win.id, work, win.constraints))
      }
      return { rects, zOrder: floating.getZOrder(), states: [] }
    },
    createDragHandler(id, host, rerender) {
      return (startEvent: PointerEvent) => {
        if (startEvent.button !== 0) return
        let lastX = startEvent.clientX
        let lastY = startEvent.clientY
        const onMove = (moveEvent: PointerEvent) => {
          const dx = moveEvent.clientX - lastX
          const dy = moveEvent.clientY - lastY
          lastX = moveEvent.clientX
          lastY = moveEvent.clientY
          floating.move(id, dx, dy, computeWorkArea(host.snapshot().viewport))
          rerender()
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      }
    },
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
    onAdd(entry, snap) {
      tree.insert(entry.id, snap.focusedId, computeWorkArea(snap.viewport))
    },
    onRemove(id) {
      tree.remove(id)
    },
    computeDesktop(snap) {
      const work = computeWorkArea(snap.viewport)
      for (const win of snap.windows) {
        if (!tree.contains(win.id)) tree.insert(win.id, snap.focusedId, work)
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
