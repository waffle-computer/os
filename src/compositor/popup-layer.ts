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
  /** Where it goes, from the window geometry of its parent. */
  geometry: Rect
  /** Where it is, or `null` until it shows its first frame. */
  place: PlaceOnPage | null
  /** What its client last asked for, while the parent is not in its place yet. */
  waiting: PopupPlacementRequest | null
  /** What its client had an answer to last, and where it was told that this puts the popup. */
  placed: { readonly rules: PopupRules; readonly geometry: Rect } | null
  grabbed: boolean
  mapped: boolean
}

interface Point {
  readonly x: number
  readonly y: number
}

/** Where a window or popup is: its window geometry starts there, in the whole pixels clients use. */
export interface PlaceOnPage extends Point {
  /** A phone shows one app at a time, and the popups of the others go with them. */
  readonly isShown: boolean
  /** Whether it stays there. A window that has just opened still moves into its place. */
  readonly isAtRest: boolean
}

export interface PopupLayerPort {
  /** Where a window is, or `null` while it is not on the page. */
  windowPlace(windowKey: string): PlaceOnPage | null
  /** Tells the client where its popup goes. It moves there with the client's next commit. */
  tell(placement: PopupPlacement): void
}

const NOWHERE: Rect = { x: 0, y: 0, width: 0, height: 0 }
/** Computed styles. */
const VISIBLE = 'visible'
const NONE = 'none'

/** Where `corner` of an element is on the page, or `null` while the element is not in it. */
export function placeOnPage(element: HTMLElement, corner: Point): PlaceOnPage | null {
  const view = element.ownerDocument.defaultView
  if (!view || !element.isConnected) return null
  const { left, top } = element.getBoundingClientRect()
  return {
    x: Math.round(left + corner.x),
    y: Math.round(top + corner.y),
    isShown: view.getComputedStyle(element).visibility === VISIBLE,
    isAtRest: isAtRest(view, element),
  }
}

/** The window manager transforms a window only while it moves, and reports when that ends. */
function isAtRest(view: Window, element: Element): boolean {
  for (let cursor: Element | null = element; cursor; cursor = cursor.parentElement) {
    const { scale, transform } = view.getComputedStyle(cursor)
    if (scale !== NONE || transform !== NONE) return false
  }
  return true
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
      place: null,
      waiting: null,
      placed: null,
      grabbed: snapshot.grabbed,
      mapped: false,
    }
    this.#popups.set(key, mounted)
    this.#bySurface.set(keyOf(mounted), mounted)
    return mounted
  }

  setArea({ width = this.#area.width, height = this.#area.height }: Partial<Size>): void {
    this.#area = { width, height }
    this.repositionAll()
  }

  /**
   * Works out where the client's rules put its popup, and tells it as soon as the parent is in its
   * place. Until then a later request takes over from this one, and nothing else waits.
   */
  place(request: PopupPlacementRequest): void {
    const popup = this.#popups.get(popupKey(request.connectionGen, request.popupId))
    if (popup?.popupIncarnation !== request.popupIncarnation) return
    popup.waiting = request
    this.#update(popup)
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

  /** Shows a popup or hides it, and along with it those that opened from it. */
  markMapped(popup: MountedPopup, mapped: boolean): void {
    if (popup.mapped === mapped) return
    popup.mapped = mapped
    this.repositionAll()
  }

  /** Windows have moved, and their popups go along. Each popup comes after the one it opened from. */
  repositionAll(): void {
    for (const popup of this.#popups.values()) this.#update(popup)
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

  /** Puts a popup where its parent now has it, and tells its client what is new about that. */
  #update(popup: MountedPopup): void {
    const parent = this.#parentPlace(popup)
    popup.place = parent && popup.mapped ? this.#placeFrom(parent, popup.geometry) : null
    popup.root.hidden = !popup.place?.isShown
    if (popup.place) this.#draw(popup, popup.place)
    if (parent?.isAtRest) this.#answer(popup, parent)
  }

  #parentPlace({ parentKey }: MountedPopup): PlaceOnPage | null {
    const parent = this.#bySurface.get(parentKey)
    return parent ? parent.place : this.#port.windowPlace(parentKey)
  }

  #placeFrom(parent: PlaceOnPage, { x, y }: Rect): PlaceOnPage {
    return { ...parent, x: parent.x + x, y: parent.y + y }
  }

  #draw({ geometry, root }: MountedPopup, { x, y }: Point): void {
    root.style.left = `${x}px`
    root.style.top = `${y}px`
    root.style.width = `${Math.max(1, geometry.width)}px`
    root.style.height = `${Math.max(1, geometry.height)}px`
  }

  #answer(popup: MountedPopup, parent: Point): void {
    const { waiting, placed } = popup
    if (waiting) {
      popup.waiting = null
      this.#tell(popup, waiting.rules, this.#fit(waiting.rules, parent), waiting.token)
      return
    }
    if (!placed?.rules.isReactive) return
    const geometry = this.#fit(placed.rules, parent)
    if (!sameRect(placed.geometry, geometry)) this.#tell(popup, placed.rules, geometry, null)
  }

  #tell(popup: MountedPopup, rules: PopupRules, geometry: Rect, token: number | null): void {
    const { connectionGen, popupId, popupIncarnation } = popup
    popup.placed = { rules, geometry }
    this.#port.tell({ connectionGen, popupId, popupIncarnation, geometry, token })
  }

  /** Where the rules put a popup of that parent, on the page. */
  #fit(rules: PopupRules, { x, y }: Point): Rect {
    const { width, height } = this.#area
    return placePopup(rules, { x: -x, y: -y, width, height })
  }
}
