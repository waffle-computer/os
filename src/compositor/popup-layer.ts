import { sameRect, type Size } from '../wm'
import { placePopup, type PopupRules } from './popup-placement'
import type { PopupPlacement, PopupPlacementRequest, PopupStateSnapshot, Rect } from './ports'
import { surfaceKey } from './surface-turns'

export interface MountedPopup {
  readonly key: string
  readonly connectionGen: number
  readonly popupId: number
  readonly popupIncarnation: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  /** The surface of the window or popup that it opened from. */
  readonly parentKey: string
  readonly root: HTMLElement
  /** Holds the canvases of the popup's surface tree. */
  readonly surfaceHost: HTMLElement
  /** Where it is, from the window geometry of its parent. */
  geometry: Rect
  /** Where it starts on the page, in whole pixels, as the client counts in those. */
  origin: Point
  /** What its client last asked for, and where it was told that this puts the popup. */
  placed: { readonly rules: PopupRules; readonly geometry: Rect } | null
  grabbed: boolean
  mapped: boolean
}

interface Point {
  readonly x: number
  readonly y: number
}

export interface PopupLayerPort {
  /** Where the window geometry of a window starts on the page. */
  windowOrigin(windowKey: string): Point
  /** Tells the client where its popup goes. It moves there with the client's next commit. */
  tell(placement: PopupPlacement): void
}

const NOWHERE: Rect = { x: 0, y: 0, width: 0, height: 0 }

function roundPoint({ x, y }: Point): Point {
  return { x: Math.round(x), y: Math.round(y) }
}

function keyOf(popup: MountedPopup): string {
  return surfaceKey(popup.connectionGen, popup.surfaceId, popup.surfaceIncarnation)
}

function popupKey(connectionGen: number, popupId: number): string {
  return `${connectionGen}:${popupId}`
}

export class PopupLayer {
  readonly #overlay: HTMLElement
  readonly #popups = new Map<string, MountedPopup>()
  readonly #bySurface = new Map<string, MountedPopup>()
  readonly #abort = new AbortController()
  readonly #port: PopupLayerPort
  /** What popups are to stay in: the whole page. */
  #area: Size

  constructor(hostRoot: HTMLElement, area: Size, port: PopupLayerPort) {
    this.#area = area
    this.#port = port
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
      popupIncarnation: snapshot.popupIncarnation,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      parentKey: surfaceKey(
        snapshot.connectionGen,
        snapshot.parentSurfaceId,
        snapshot.parentSurfaceIncarnation,
      ),
      root,
      surfaceHost,
      geometry: NOWHERE,
      origin: NOWHERE,
      placed: null,
      grabbed: snapshot.grabbed,
      mapped: false,
    }
    this.#popups.set(key, mounted)
    this.#bySurface.set(keyOf(mounted), mounted)
    this.#positionPopup(mounted)
    return mounted
  }

  setArea({ width = this.#area.width, height = this.#area.height }: Partial<Size>): void {
    this.#area = { width, height }
    this.repositionAll()
  }

  /** Works out where the client's rules put its popup, and tells it. */
  place({ connectionGen, popupId, popupIncarnation, rules, token }: PopupPlacementRequest): void {
    const popup = this.#popups.get(popupKey(connectionGen, popupId))
    if (popup?.popupIncarnation === popupIncarnation) this.#place(popup, rules, token)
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
    popup.root.hidden = !mapped
    if (mapped) this.#positionPopup(popup)
  }

  /** Windows have moved, and their popups go along. Each popup comes after the one it opened from. */
  repositionAll(): void {
    for (const popup of this.#popups.values()) {
      this.#positionPopup(popup)
      if (popup.placed?.rules.isReactive) this.#placeAgain(popup, popup.placed.rules)
    }
  }

  unmap(connectionGen: number, popupId: number): MountedPopup | undefined {
    const key = popupKey(connectionGen, popupId)
    const popup = this.#popups.get(key)
    if (!popup) return undefined
    this.#popups.delete(key)
    this.#bySurface.delete(keyOf(popup))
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

  #placeAgain(popup: MountedPopup, rules: PopupRules): void {
    const { placed } = popup
    if (placed && !sameRect(placed.geometry, this.#placeOf(popup, rules))) {
      this.#place(popup, rules, null)
    }
  }

  #place(popup: MountedPopup, rules: PopupRules, token: number | null): void {
    const { connectionGen, popupId, popupIncarnation } = popup
    const geometry = this.#placeOf(popup, rules)
    popup.placed = { rules, geometry }
    this.#port.tell({ connectionGen, popupId, popupIncarnation, geometry, token })
  }

  #placeOf(popup: MountedPopup, rules: PopupRules): Rect {
    const parent = this.#parentOrigin(popup)
    const { width, height } = this.#area
    return placePopup(rules, { x: -parent.x, y: -parent.y, width, height })
  }

  #parentOrigin({ parentKey }: MountedPopup): Point {
    const parent = this.#bySurface.get(parentKey)
    return parent ? parent.origin : roundPoint(this.#port.windowOrigin(parentKey))
  }

  #positionPopup(popup: MountedPopup): void {
    const { geometry, root } = popup
    const parent = this.#parentOrigin(popup)
    popup.origin = { x: parent.x + geometry.x, y: parent.y + geometry.y }
    root.style.left = `${popup.origin.x}px`
    root.style.top = `${popup.origin.y}px`
    root.style.width = `${Math.max(1, geometry.width)}px`
    root.style.height = `${Math.max(1, geometry.height)}px`
  }
}
