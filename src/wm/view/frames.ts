import { ResizeEdge, WindowKind, type ResizeEdgeValue } from '../contract'
import type { OutputView, WindowView, WmFrame } from '../engine/frame'
import { markPart, WmPart, hitPart } from '../sensors/parts'
import { TabBar } from './tab-bar'

export interface MountLookup {
  get(id: string): HTMLElement | undefined
}

export interface FrameViewActions {
  focus(id: string): void
  close(id: string): void
  newTerminal(): void
  /** Logical focus as the engine sees it now (DOM focus may already agree). */
  focusedId(): string | null
  /** Called after a frame changed window geometry or visibility in the DOM. */
  layoutApplied(): void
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

const FrameClass = {
  Focused: 'is-focused',
  Borderless: 'is-borderless',
} as const

const FOCUS_IN_EVENT = 'focusin'

interface FrameNodes {
  readonly frame: HTMLElement
  readonly bar: HTMLElement
  readonly title: HTMLElement
  readonly body: HTMLElement
  readonly mount: HTMLElement
  view: WindowView | null
}

function buildFrame(doc: Document, view: WindowView, mount: HTMLElement): FrameNodes {
  const wayland = view.kind === WindowKind.Wayland
  const frame = doc.createElement('section')
  frame.className = wayland ? 'wos-win wayland-window' : 'wos-win wos-terminal-window'
  frame.dataset.windowId = view.id
  frame.dataset.windowKind = view.kind
  markPart(frame, WmPart.Frame)

  const bar = doc.createElement('div')
  bar.className = wayland ? 'wos-win-bar wayland-titlebar' : 'wos-win-bar'
  markPart(bar, WmPart.Title)
  const title = doc.createElement('span')
  title.className = wayland ? 'wos-win-title wayland-title' : 'wos-win-title'
  const close = doc.createElement('button')
  close.type = 'button'
  close.className = wayland ? 'wos-win-close wayland-close' : 'wos-win-close'
  close.textContent = '×'
  close.setAttribute('aria-label', 'Close window')
  markPart(close, WmPart.Close)
  bar.append(title, close)

  const body = doc.createElement('div')
  body.className = 'wos-win-body'
  markPart(body, WmPart.Body)
  body.append(mount)
  frame.append(bar, body)

  for (const [className, edge] of RESIZE_HANDLES) {
    const handle = doc.createElement('div')
    handle.className = `wos-resize-handle ${className}`
    markPart(handle, WmPart.Edge)
    handle.dataset.wmEdge = String(edge)
    frame.append(handle)
  }
  return { frame, bar, title, body, mount, view: null }
}

function writeAppId(frame: HTMLElement, appId: string): void {
  if (appId) frame.dataset.appId = appId
  else delete frame.dataset.appId
}

/**
 * Writes only what changed between two views of one window. Returns whether the window's
 * geometry, visibility or chrome changed (what `layoutApplied` listeners measure).
 */
function writeFrame(nodes: FrameNodes, view: WindowView, prev: WindowView | null): boolean {
  const { frame } = nodes
  if (prev?.label !== view.label) nodes.title.textContent = view.label
  if (prev?.appId !== view.appId) writeAppId(frame, view.appId)
  if (prev?.focused !== view.focused) frame.classList.toggle(FrameClass.Focused, view.focused)
  if (prev?.zIndex !== view.zIndex) frame.style.zIndex = String(view.zIndex)
  const { rect } = view
  const moved = prev?.rect.x !== rect.x || prev.rect.y !== rect.y
  const resizedX = prev?.rect.width !== rect.width
  const resizedY = prev?.rect.height !== rect.height
  const shown = prev?.visible !== view.visible
  const chrome = prev?.borderless !== view.borderless
  if (moved) frame.style.translate = `${rect.x}px ${rect.y}px`
  if (resizedX) frame.style.width = `${rect.width}px`
  if (resizedY) frame.style.height = `${rect.height}px`
  if (shown) frame.hidden = !view.visible
  if (chrome) {
    frame.classList.toggle(FrameClass.Borderless, view.borderless)
    nodes.bar.hidden = view.borderless
  }
  return moved || resizedX || resizedY || shown || chrome
}

function detach(nodes: FrameNodes): void {
  if (nodes.mount.parentElement === nodes.body) nodes.mount.remove()
  nodes.frame.remove()
}

/**
 * Keyed window frames for one output. Builds chrome once per window, moves the registered
 * mount in once and never re-parents it, and writes only the fields that changed.
 */
export class FrameView {
  readonly #outputId: string
  readonly #doc: Document
  readonly #layer: HTMLElement
  readonly #tabBar: TabBar
  readonly #mounts: MountLookup
  readonly #actions: FrameViewActions
  readonly #frames = new Map<string, FrameNodes>()
  #output: OutputView | null = null

  constructor(
    root: HTMLElement,
    outputId: string,
    mounts: MountLookup,
    actions: FrameViewActions,
    signal: AbortSignal,
  ) {
    this.#outputId = outputId
    this.#doc = root.ownerDocument
    this.#mounts = mounts
    this.#actions = actions
    const layer = this.#doc.createElement('div')
    layer.className = 'wos-wm'
    this.#tabBar = new TabBar(
      this.#doc,
      { select: (id) => actions.focus(id), newTerminal: () => actions.newTerminal() },
      signal,
    )
    layer.append(this.#tabBar.element)
    layer.addEventListener('click', (event) => this.#onClick(event), { signal })
    layer.addEventListener(FOCUS_IN_EVENT, (event) => this.#onFocusIn(event), { signal })
    root.append(layer)
    this.#layer = layer
    signal.addEventListener('abort', () => this.#dispose(), { once: true })
  }

  /** The `.wos-wm` element windows are drawn in. */
  get element(): HTMLElement {
    return this.#layer
  }

  render(frame: WmFrame): void {
    const output = frame.outputs.get(this.#outputId)
    if (!output) return
    const prev = this.#output
    this.#output = output
    let wrote = prev !== output && this.#applyOutput(output, prev)
    for (const id of output.windowIds) {
      const view = frame.windows.get(id)
      if (view && this.#applyWindow(view)) wrote = true
    }
    if (this.#removeStale(new Set(output.windowIds))) wrote = true
    // After the windows, so the browser clamps the scroll against the new layout's width.
    if (prev !== output && this.#applyScroll(output, prev)) wrote = true
    this.#tabBar.render(output, frame.windows)
    if (wrote) this.#actions.layoutApplied()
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
    return prev?.layout !== output.layout || prev.presentation !== output.presentation
  }

  /** Layouts without a scroll position sit at 0, so leaving Scrolling never leaves an offset. */
  #applyScroll(output: OutputView, prev: OutputView | null): boolean {
    const prevScroll = prev?.scrollLeft ?? null
    // Only Scrolling has an offset; between the other layouts the layer is already at 0.
    if (output.scrollLeft === null && prevScroll === null) return false
    const scrollLeft = output.scrollLeft ?? 0
    this.#layer.scrollLeft = scrollLeft
    return (prevScroll ?? 0) !== scrollLeft
  }

  #applyWindow(view: WindowView): boolean {
    const nodes = this.#frames.get(view.id) ?? this.#build(view)
    if (!nodes || nodes.view === view) return false
    const prev = nodes.view
    nodes.view = view
    return writeFrame(nodes, view, prev)
  }

  #build(view: WindowView): FrameNodes | undefined {
    const mount = this.#mounts.get(view.id)
    if (!mount) return undefined
    const nodes = buildFrame(this.#doc, view, mount)
    this.#frames.set(view.id, nodes)
    this.#layer.insertBefore(nodes.frame, this.#tabBar.element)
    return nodes
  }

  #removeStale(live: ReadonlySet<string>): boolean {
    let removed = false
    for (const [id, nodes] of Array.from(this.#frames)) {
      if (live.has(id)) continue
      detach(nodes)
      this.#frames.delete(id)
      removed = true
    }
    return removed
  }

  #onClick(event: MouseEvent): void {
    const hit = hitPart(event.target)
    if (hit?.part !== WmPart.Close) return
    event.stopPropagation()
    this.#actions.close(hit.windowId)
  }

  #onFocusIn(event: FocusEvent): void {
    const hit = hitPart(event.target)
    if (!hit || hit.part === WmPart.Close) return
    if (this.#actions.focusedId() === hit.windowId) return
    this.#actions.focus(hit.windowId)
  }

  #dispose(): void {
    for (const nodes of this.#frames.values()) detach(nodes)
    this.#frames.clear()
    this.#layer.remove()
  }
}
