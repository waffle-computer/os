import { WindowKind, type WindowKindValue } from '../contract'
import type { WindowView } from '../engine/frame'
import type { Point } from '../engine/geometry'
import { releaseDecoration, type FrameNodes } from './frame-parts'

export const FrameClass = {
  Focused: 'is-focused',
  Borderless: 'is-borderless',
  Maximized: 'is-maximized',
  Leaving: 'is-leaving',
  Minimizing: 'is-minimizing',
  DepartingFront: 'is-departing-front',
} as const

/** Marks an element that has the keyboard in a window until the window's content is there. */
export const STAND_IN = 'data-wm-stand-in'

/** Works for every document, where `instanceof` knows only this one's. */
export function isElement(target: EventTarget | null): target is Element {
  return target !== null && 'hasAttribute' in target
}

const TITLE_HEIGHT = '--wos-title-height'
const WINDOW_LEVEL = '--wos-window-level'
/**
 * A frame the user is resizing gets its own compositor layer, so a move of its left or top edge
 * only re-composites the window's shadow.
 */
const INTERACTING_WILL_CHANGE = 'translate'
const NO_WILL_CHANGE = ''

/** Kind classes mark live windows only; a closing frame drops its class. */
const KIND_CLASSES: Readonly<Record<WindowKindValue, string>> = {
  [WindowKind.App]: 'wos-app-window',
  [WindowKind.Wayland]: 'wayland-window',
  [WindowKind.Terminal]: 'wos-terminal-window',
}

export function buildFrame(doc: Document, view: WindowView, mount: HTMLElement): FrameNodes {
  const frame = doc.createElement('section')
  frame.className = 'wos-win'
  frame.classList.add(KIND_CLASSES[view.kind])
  frame.dataset.windowId = view.id
  frame.dataset.windowKind = view.kind
  const bar = doc.createElement('div')
  bar.className = 'wos-win-bar'
  const body = doc.createElement('div')
  body.className = 'wos-win-body'
  const grips = doc.createElement('div')
  grips.className = 'wos-win-grips'
  body.append(mount)
  frame.append(bar, body, grips)
  return { frame, bar, body, grips, mount, view: null, decoration: null, retired: false }
}

/** The mount's logical corner before scrolling, independent of a slide or hidden frame's CSS. */
export function mountOrigin(
  layer: HTMLElement,
  { frame, body, mount }: FrameNodes,
  rect: Point,
): Point {
  const origin = layer.getBoundingClientRect()
  // Each offset starts inside its parent's border. Terminal bodies reserve a grid stroke.
  const bodyX = origin.left + rect.x + frame.clientLeft + body.offsetLeft
  const bodyY = origin.top + rect.y + frame.clientTop + body.offsetTop
  return {
    x: bodyX + body.clientLeft + mount.offsetLeft,
    y: bodyY + body.clientTop + mount.offsetTop,
  }
}

function writeAppId(frame: HTMLElement, appId: string): void {
  if (appId) frame.dataset.appId = appId
  else delete frame.dataset.appId
}

// WebKit can keep the active field inside a window after visibility changes.
export function blurWithin(frame: HTMLElement) {
  const active = frame.ownerDocument.activeElement as HTMLElement | null
  if (frame.contains(active) && typeof active?.blur === 'function') active.blur()
}

/**
 * Writes only what changed between two views of one window. Returns whether the window's
 * geometry, visibility or chrome changed (what `layoutApplied` listeners measure).
 */
export function writeFrame(nodes: FrameNodes, view: WindowView, prev: WindowView | null): boolean {
  const { frame } = nodes
  if (prev?.appId !== view.appId) writeAppId(frame, view.appId)
  if (prev?.focused !== view.focused) frame.classList.toggle(FrameClass.Focused, view.focused)
  if (prev?.maximized !== view.maximized)
    frame.classList.toggle(FrameClass.Maximized, view.maximized)
  if (prev?.zIndex !== view.zIndex) frame.style.setProperty(WINDOW_LEVEL, String(view.zIndex))
  if (prev?.interacting !== view.interacting) {
    frame.style.willChange = view.interacting ? INTERACTING_WILL_CHANGE : NO_WILL_CHANGE
  }
  const { rect } = view
  const moved = prev?.rect.x !== rect.x || prev.rect.y !== rect.y
  const resizedX = prev?.rect.width !== rect.width
  const resizedY = prev?.rect.height !== rect.height
  const shown = prev?.visible !== view.visible
  const chrome =
    prev?.borderless !== view.borderless || prev.titleBarHeightPx !== view.titleBarHeightPx
  if (moved && !frame.classList.contains(FrameClass.Minimizing))
    frame.style.translate = `${rect.x}px ${rect.y}px`
  if (resizedX) frame.style.width = `${rect.width}px`
  if (resizedY) frame.style.height = `${rect.height}px`
  if (shown) frame.hidden = !view.visible
  if (chrome) {
    frame.classList.toggle(FrameClass.Borderless, view.borderless)
    frame.style.setProperty(TITLE_HEIGHT, `${view.titleBarHeightPx}px`)
    nodes.bar.hidden = view.titleBarHeightPx === 0
  }
  return moved || resizedX || resizedY || shown || chrome
}

const exiting = new WeakMap<HTMLElement, FrameNodes>()

/** Run the client's visual disposer after its last paint, immediately if it has no exit. */
export function afterWindowExit(mount: HTMLElement, dispose: () => void): void {
  const nodes = exiting.get(mount)
  if (!nodes) return dispose()
  nodes.release = dispose
}

export function detach(nodes: FrameNodes): void {
  if (exiting.get(nodes.mount) === nodes) exiting.delete(nodes.mount)
  const release = nodes.release
  nodes.release = undefined
  try {
    releaseDecoration(nodes)
  } finally {
    if (nodes.mount.parentElement === nodes.body) nodes.mount.remove()
    nodes.frame.remove()
    release?.()
  }
}

/**
 * A closing frame stops being a window at once: sensors and tests no longer find it, and a
 * frame closed mid-drag gives up its compositor layer for the exit fade.
 */
export function retire(nodes: FrameNodes): void {
  const { frame, mount } = nodes
  const { kind } = nodes.view!
  exiting.set(mount, nodes)
  // The successor can take focus before inert blurs the outgoing client or its title bar.
  blurWithin(frame)
  frame.style.willChange = NO_WILL_CHANGE
  delete frame.dataset.windowId
  frame.inert = true
  delete frame.dataset.windowKind
  frame.classList.remove(KIND_CLASSES[kind])
  frame.classList.add(FrameClass.Leaving)
  frame.setAttribute('aria-hidden', 'true')
}

const VISIBLE = 'visible'
const CONCEALED = 'hidden'

/** Place a parked mount once, without registering, decorating or animating the new frame. */
export function concealFrame(
  layer: HTMLElement,
  before: HTMLElement | null,
  view: WindowView,
  mount: HTMLElement,
) {
  const doc = layer.ownerDocument
  const stage = layer.parentElement
  const parking = mount.parentElement
  const next = mount.nextSibling
  if (!stage || !parking || !mount.isConnected || !mount.hidden || mount.ownerDocument !== doc)
    return null
  if (doc.defaultView?.document !== doc || doc.visibilityState !== VISIBLE) return null
  if (doc.defaultView.getComputedStyle(layer).visibility !== VISIBLE) return null
  const nodes = buildFrame(doc, view, mount)
  const { frame, body } = nodes
  const discard = () => {
    if (doc.defaultView?.document !== doc || frame.ownerDocument !== doc) return
    if (mount.parentElement === body && parking.ownerDocument === doc && parking.isConnected)
      parking.insertBefore(mount, next?.parentNode === parking ? next : null)
    frame.remove()
  }
  const owned = () => {
    if (doc.defaultView?.document !== doc || doc.defaultView.closed) return false
    if (layer.parentElement !== stage || layer.ownerDocument !== doc || !layer.isConnected)
      return false
    return (
      frame.parentElement === layer && body.parentElement === frame && mount.parentElement === body
    )
  }
  const attached = () => owned() && doc.visibilityState === VISIBLE
  const current = () => {
    if (!attached() || doc.defaultView?.getComputedStyle(layer).visibility !== VISIBLE) return false
    const origin = layer.getBoundingClientRect()
    const client = body.getBoundingClientRect()
    return (
      client.left === origin.left + view.rect.x &&
      client.top === origin.top + view.rect.y + view.titleBarHeightPx &&
      client.width === view.rect.width &&
      client.height === view.rect.height - view.titleBarHeightPx &&
      view.rect.x + view.rect.width <= origin.width &&
      view.rect.y + view.rect.height <= origin.height
    )
  }
  try {
    frame.inert = true
    frame.style.visibility = CONCEALED
    nodes.view = view
    writeFrame(nodes, view, null)
    layer.insertBefore(frame, before)
    if (current()) return { nodes, attached, current, owned, discard }
    discard()
    return null
  } catch (error) {
    discard()
    throw error
  }
}
