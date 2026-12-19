import { sameRect } from '../wm'
import type { PopupStateSnapshot, Rect } from './ports'

export interface MountedPopup {
  readonly key: string
  readonly connectionGen: number
  readonly popupId: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly parentSurfaceId: number | null
  readonly root: HTMLElement
  /** Holds the canvases of the popup's surface tree. */
  readonly surfaceHost: HTMLElement
  geometry: Rect
  grabbed: boolean
  mapped: boolean
}

function popupKey(connectionGen: number, popupId: number): string {
  return `${connectionGen}:${popupId}`
}

/** The surface of a window that popups open from. */
type PopupParent = Pick<MountedPopup, 'connectionGen' | 'surfaceId'>

export class PopupLayer {
  readonly #overlay: HTMLElement
  readonly #popups = new Map<string, MountedPopup>()
  readonly #bySurface = new Map<string, MountedPopup>()
  readonly #abort = new AbortController()
  /** The window that is dragged, which its popups don't follow. */
  #dragged: PopupParent | null = null
  readonly #resolveParentOrigin: (
    connectionGen: number,
    surfaceId: number | null,
  ) => { x: number; y: number }

  constructor(
    hostRoot: HTMLElement,
    resolveParentOrigin: (
      connectionGen: number,
      surfaceId: number | null,
    ) => { x: number; y: number },
  ) {
    this.#resolveParentOrigin = resolveParentOrigin
    const overlay = hostRoot.ownerDocument.createElement('div')
    overlay.className = 'wos-popup-layer'
    hostRoot.append(overlay)
    this.#overlay = overlay

    // Dismissal belongs to the WM layer stack: each connection's grabbed chain is one layer.
    hostRoot.ownerDocument.addEventListener(
      'scroll',
      () => {
        if (this.#popups.size > 0) this.repositionAll()
      },
      { signal: this.#abort.signal, capture: true, passive: true },
    )
  }

  get count(): number {
    return this.#popups.size
  }

  all(): IterableIterator<MountedPopup> {
    return this.#popups.values()
  }

  hasGrabbed(connectionGen: number): boolean {
    for (const popup of this.#popups.values()) {
      if (popup.connectionGen === connectionGen && popup.grabbed) return true
    }
    return false
  }

  applyCursor(connectionGen: number, css: string): void {
    for (const popup of this.#popups.values()) {
      if (popup.connectionGen === connectionGen) {
        popup.root.style.cursor = css
      }
    }
  }

  register(snapshot: PopupStateSnapshot): MountedPopup {
    const key = popupKey(snapshot.connectionGen, snapshot.popupId)
    const existing = this.#popups.get(key)
    if (existing) {
      existing.grabbed = snapshot.grabbed
      return existing
    }
    const root = this.#overlay.ownerDocument.createElement('div')
    root.className = 'wayland-popup'
    root.dataset.connection = String(snapshot.connectionGen)
    root.dataset.popup = String(snapshot.popupId)
    root.dataset.surface = String(snapshot.surfaceId)
    root.hidden = true
    const surfaceHost = this.#overlay.ownerDocument.createElement('div')
    surfaceHost.className = 'wayland-surface-host'
    root.append(surfaceHost)
    this.#overlay.append(root)
    const mounted: MountedPopup = {
      key,
      connectionGen: snapshot.connectionGen,
      popupId: snapshot.popupId,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      parentSurfaceId: snapshot.parentSurfaceId,
      root,
      surfaceHost,
      geometry: snapshot.geometry,
      grabbed: snapshot.grabbed,
      mapped: false,
    }
    this.#popups.set(key, mounted)
    this.#bySurface.set(
      `${snapshot.connectionGen}:${snapshot.surfaceId}:${snapshot.surfaceIncarnation}`,
      mounted,
    )
    this.#positionPopup(mounted)
    return mounted
  }

  getBySurfaceKey(surfaceKey: string): MountedPopup | undefined {
    return this.#bySurface.get(surfaceKey)
  }

  /** Moves a popup, and along with it those that opened from it. */
  move(popup: MountedPopup, geometry: Rect): void {
    if (sameRect(popup.geometry, geometry)) return
    popup.geometry = geometry
    this.repositionAll()
  }

  markMapped(popup: MountedPopup, mapped: boolean): void {
    popup.mapped = mapped
    this.#show(popup)
  }

  /** Hides the popups of `dragged`, and those that opened from them, until the next call. */
  hideOver(dragged: PopupParent | null): void {
    this.#dragged = dragged
    for (const popup of this.#popups.values()) this.#show(popup)
  }

  #show(popup: MountedPopup): void {
    const shown = popup.mapped && !this.#isDragged(popup)
    popup.root.hidden = !shown
    if (shown) this.#positionPopup(popup)
  }

  /** Whether `popup` opened from the dragged window, or from a popup that did. */
  #isDragged({ connectionGen, parentSurfaceId }: MountedPopup): boolean {
    const dragged = this.#dragged
    if (dragged?.connectionGen !== connectionGen) return false
    if (parentSurfaceId === dragged.surfaceId) return true
    const parent = Array.from(this.#popups.values()).find(
      (other) => other.connectionGen === connectionGen && other.surfaceId === parentSurfaceId,
    )
    return parent !== undefined && this.#isDragged(parent)
  }

  repositionAll(): void {
    for (const popup of this.#popups.values()) {
      this.#positionPopup(popup)
    }
  }

  unmap(connectionGen: number, popupId: number): MountedPopup | undefined {
    const key = popupKey(connectionGen, popupId)
    const popup = this.#popups.get(key)
    if (!popup) return undefined
    this.#popups.delete(key)
    this.#bySurface.delete(`${popup.connectionGen}:${popup.surfaceId}:${popup.surfaceIncarnation}`)
    popup.root.remove()
    return popup
  }

  cleanupConnection(connectionGen: number): MountedPopup[] {
    const removed: MountedPopup[] = []
    for (const popup of Array.from(this.#popups.values())) {
      if (popup.connectionGen !== connectionGen) continue
      const done = this.unmap(popup.connectionGen, popup.popupId)
      if (done) removed.push(done)
    }
    return removed
  }

  dispose(): void {
    this.#abort.abort()
    for (const popup of this.#popups.values()) popup.root.remove()
    this.#popups.clear()
    this.#bySurface.clear()
    this.#overlay.remove()
  }

  #positionPopup(popup: MountedPopup): void {
    const origin = this.#resolveParentOrigin(popup.connectionGen, popup.parentSurfaceId)
    popup.root.style.left = `${Math.round(origin.x + popup.geometry.x)}px`
    popup.root.style.top = `${Math.round(origin.y + popup.geometry.y)}px`
    popup.root.style.width = `${Math.max(1, Math.round(popup.geometry.width))}px`
    popup.root.style.height = `${Math.max(1, Math.round(popup.geometry.height))}px`
  }
}
