import { sameRect, type Size } from '../wm'
import { adoptElement } from './tree/host-helpers'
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
  /** What its client last asked for, and where it was told that this puts the popup. */
  placed: { readonly rules: PopupRules; readonly geometry: Rect } | null
  grabbed: boolean
  mapped: boolean
}

/** Where the window geometry of a window or popup starts, in the whole pixels clients use. */
export interface Point {
  readonly x: number
  readonly y: number
}

/** Where a window or popup is drawn. */
interface PlaceOnPage extends Point {
  readonly isShown: boolean
}

/** Where a window is that popups open from. */
export interface ParentPlace {
  readonly now: Point
  /** Once nothing moves it any more. */
  readonly atRest: Point
  /** `false` while its popups hide: the window is dragged, or a phone shows another app. */
  readonly isShown: boolean
  /** The document currently hosting the parent window; defaults to the main overlay document. */
  readonly document?: Document
}

/** A capture-phase pointerdown in a secondary document while grabbed popups are mounted there. */
export interface PopupOutsidePress {
  readonly document: Document
  readonly grabbed: readonly number[]
  readonly inside: readonly number[]
}

export interface PopupLayerPort {
  /** Where a window is, or `null` while it is not open. */
  windowPlace(windowKey: string): ParentPlace | null
  /** Which document owns a window, even before it has a layout place. */
  windowDocument?(windowKey: string): Document | null
  /** Tells the client where its popup goes. It moves there with the client's next commit. */
  tell(placement: PopupPlacement): void
  /** A capture-phase pointerdown in a secondary document landed outside at least one grabbed chain there. */
  outsidePress?(press: PopupOutsidePress): void
  /** A secondary document retired while grabbed popup chains had popups mounted in it. */
  documentRetired?(doc: Document, grabbedConnections: readonly number[]): void
  /** Adopts a popup root into `targetDoc` without adopting transferred `<canvas>` descendants. */
  adoptPopup?(popup: MountedPopup, targetDoc: Document): void
}

interface DocumentOverlay {
  readonly document: Document
  readonly overlay: HTMLElement
  readonly abort: AbortController
  area: Size
  readonly isMain: boolean
}

const NOWHERE: Rect = { x: 0, y: 0, width: 0, height: 0 }
const OVERLAY_CLASS = 'wos-popup-layer'
const POPUP_CLASS = 'wayland-popup'
const SURFACE_HOST_CLASS = 'wayland-surface-host'
const SCROLL_EVENT = 'scroll'
const OUTSIDE_PRESS_EVENT = 'pointerdown'

function from(parent: Point, { x, y }: Point): Point {
  return { x: parent.x + x, y: parent.y + y }
}

function keyOf(popup: MountedPopup): string {
  return surfaceKey(popup.connectionGen, popup.surfaceId, popup.surfaceIncarnation)
}

function popupKey(connectionGen: number, popupId: number): string {
  return `${connectionGen}:${popupId}`
}

export class PopupLayer {
  readonly #main: DocumentOverlay
  readonly #overlays = new Map<Document, DocumentOverlay>()
  readonly #popups = new Map<string, MountedPopup>()
  readonly #bySurface = new Map<string, MountedPopup>()
  readonly #abort = new AbortController()
  readonly #port: PopupLayerPort
  #disposed = false

  constructor(hostRoot: HTMLElement, area: Size, port: PopupLayerPort) {
    this.#port = port
    const doc = hostRoot.ownerDocument
    const overlay = doc.createElement('div')
    overlay.className = OVERLAY_CLASS
    hostRoot.append(overlay)
    this.#main = {
      document: doc,
      overlay,
      abort: this.#abort,
      area: { ...area },
      isMain: true,
    }
    this.#overlays.set(doc, this.#main)

    // Dismissal on Main belongs to the WM layer stack: each connection's grabbed chain is one layer.
    doc.addEventListener(
      SCROLL_EVENT,
      () => {
        if (this.#popups.size > 0) this.repositionAll()
      },
      { signal: this.#abort.signal, capture: true, passive: true },
    )
  }

  get count(): number {
    return this.#popups.size
  }

  overlayOf(doc: Document): HTMLElement | undefined {
    return this.#overlays.get(doc)?.overlay
  }

  /** Binds a popup overlay to an attached secondary desktop document until `signal` aborts. */
  attachDocument(hostRoot: HTMLElement, area: Size, signal: AbortSignal): void {
    if (this.#disposed || signal.aborted) return
    const doc = hostRoot.ownerDocument
    if (this.#overlays.has(doc)) {
      this.setDocumentArea(doc, area)
      return
    }
    const overlay = doc.createElement('div')
    overlay.className = OVERLAY_CLASS
    hostRoot.append(overlay)
    const abort = new AbortController()
    const entry: DocumentOverlay = {
      document: doc,
      overlay,
      abort,
      area: { ...area },
      isMain: false,
    }
    this.#overlays.set(doc, entry)
    doc.addEventListener(
      SCROLL_EVENT,
      () => {
        if (this.#popups.size > 0) this.repositionAll()
      },
      { signal: abort.signal, capture: true, passive: true },
    )
    doc.addEventListener(
      OUTSIDE_PRESS_EVENT,
      (event) => this.#handleOutsidePress(doc, event.target),
      { signal: abort.signal, capture: true },
    )
    signal.addEventListener('abort', () => this.retireDocument(doc), {
      once: true,
      signal: abort.signal,
    })
    this.repositionAll()
  }

  setDocumentArea(doc: Document, area: Partial<Size>): void {
    const entry = this.#overlays.get(doc)
    if (!entry) return
    entry.area = {
      width: area.width ?? entry.area.width,
      height: area.height ?? entry.area.height,
    }
    this.repositionAll()
  }

  all(): IterableIterator<MountedPopup> {
    return this.#popups.values()
  }

  firstGrabbed(connectionGen: number): MountedPopup | null {
    for (const popup of this.#popups.values()) {
      if (popup.connectionGen === connectionGen && popup.grabbed) return popup
    }
    return null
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
    const parentKey = surfaceKey(
      snapshot.connectionGen,
      snapshot.parentSurfaceId,
      snapshot.parentSurfaceIncarnation,
    )
    const target = this.#overlayForParent(parentKey) ?? this.#main
    const root = target.document.createElement('div')
    root.className = POPUP_CLASS
    root.dataset.connection = String(snapshot.connectionGen)
    root.dataset.popup = String(snapshot.popupId)
    root.dataset.surface = String(snapshot.surfaceId)
    root.hidden = true
    const surfaceHost = target.document.createElement('div')
    surfaceHost.className = SURFACE_HOST_CLASS
    root.append(surfaceHost)
    target.overlay.append(root)
    const mounted: MountedPopup = {
      key,
      connectionGen: snapshot.connectionGen,
      popupId: snapshot.popupId,
      popupIncarnation: snapshot.popupIncarnation,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      parentKey,
      root,
      surfaceHost,
      geometry: NOWHERE,
      place: null,
      placed: null,
      grabbed: snapshot.grabbed,
      mapped: false,
    }
    this.#popups.set(key, mounted)
    this.#bySurface.set(keyOf(mounted), mounted)
    return mounted
  }

  setArea(area: Partial<Size>): void {
    this.setDocumentArea(this.#main.document, area)
  }

  /** Works out where the client's rules put its popup, and tells it. */
  place({ connectionGen, popupId, popupIncarnation, rules, token }: PopupPlacementRequest): void {
    const popup = this.#popups.get(popupKey(connectionGen, popupId))
    if (popup?.popupIncarnation !== popupIncarnation) return
    this.#tell(popup, rules, this.#fit(popup, rules), token)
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
    if (this.#disposed) return
    this.#disposed = true
    this.#abort.abort()
    for (const entry of this.#overlays.values()) {
      entry.abort.abort()
      entry.overlay.remove()
    }
    this.#overlays.clear()
    for (const popup of this.#popups.values()) popup.root.remove()
    this.#popups.clear()
    this.#bySurface.clear()
  }

  /** Puts a popup where its parent now has it, and tells its client what is new about that. */
  #update(popup: MountedPopup): void {
    const target = this.#overlayForParent(popup.parentKey)
    if (!target) {
      popup.place = null
      this.#hidePopup(popup)
      return
    }
    if (popup.root.parentElement !== target.overlay) {
      if (this.#port.adoptPopup) this.#port.adoptPopup(popup, target.document)
      else adoptElement(target.document, popup.root)
      target.overlay.append(popup.root)
    }
    const parent = this.#parentPlace(popup)
    popup.place = parent && popup.mapped ? { ...parent, ...from(parent, popup.geometry) } : null
    popup.root.hidden = !popup.place?.isShown
    if (popup.place) this.#draw(popup, popup.place)
    this.#refit(popup)
  }

  #hidePopup(popup: MountedPopup): void {
    const active = popup.root.ownerDocument.activeElement
    if (!active || !popup.root.contains(active)) popup.root.hidden = true
  }

  #rootWindowKey(startKey: string): string {
    let key = startKey
    const visited = new Set<string>()
    while (!visited.has(key)) {
      visited.add(key)
      const parent = this.#bySurface.get(key)
      if (!parent) return key
      key = parent.parentKey
    }
    return key
  }

  #overlayForParent(parentKey: string): DocumentOverlay | undefined {
    const windowKey = this.#rootWindowKey(parentKey)
    const doc =
      this.#port.windowDocument?.(windowKey) ??
      this.#port.windowPlace(windowKey)?.document ??
      this.#main.document
    return this.#overlays.get(doc)
  }

  #parentPlace({ parentKey }: MountedPopup): PlaceOnPage | null {
    const parent = this.#bySurface.get(parentKey)
    if (parent) return parent.place
    const window = this.#port.windowPlace(parentKey)
    return window && { ...window.now, isShown: window.isShown }
  }

  /** Where the parent comes to rest: a popup goes to where its client was last told. */
  #parentRestingPlace({ parentKey }: MountedPopup): Point | null {
    const parent = this.#bySurface.get(parentKey)
    if (!parent) return this.#port.windowPlace(parentKey)?.atRest ?? null
    const origin = this.#parentRestingPlace(parent)
    return origin && parent.placed && from(origin, parent.placed.geometry)
  }

  #draw({ geometry, root }: MountedPopup, { x, y }: Point): void {
    root.style.left = `${x}px`
    root.style.top = `${y}px`
    root.style.width = `${Math.max(1, geometry.width)}px`
    root.style.height = `${Math.max(1, geometry.height)}px`
  }

  #refit(popup: MountedPopup): void {
    const { placed } = popup
    if (!placed?.rules.isReactive) return
    const geometry = this.#fit(popup, placed.rules)
    if (!sameRect(placed.geometry, geometry)) this.#tell(popup, placed.rules, geometry, null)
  }

  #tell(popup: MountedPopup, rules: PopupRules, geometry: Rect, token: number | null): void {
    const { connectionGen, popupId, popupIncarnation } = popup
    popup.placed = { rules, geometry }
    this.#port.tell({ connectionGen, popupId, popupIncarnation, geometry, token })
  }

  /**
   * Where the rules put the popup so that it stays on its document. Its client may wait for the
   * answer before it draws the parent, which has no place until then, and nothing limits the popup.
   */
  #fit(popup: MountedPopup, rules: PopupRules): Rect {
    const parent = this.#parentRestingPlace(popup)
    if (!parent) return placePopup(rules, null)
    const target = this.#overlayForParent(popup.parentKey)
    if (!target) return placePopup(rules, null)
    const { width, height } = target.area
    return placePopup(rules, { x: -parent.x, y: -parent.y, width, height })
  }

  #handleOutsidePress(doc: Document, target: EventTarget | null): void {
    const grabbed = new Set<number>()
    for (const popup of this.#popups.values()) {
      if (popup.grabbed && popup.root.ownerDocument === doc) grabbed.add(popup.connectionGen)
    }
    if (grabbed.size === 0) return
    const inside: number[] = []
    for (const connectionGen of grabbed) {
      if (this.#containsTarget(connectionGen, doc, target)) inside.push(connectionGen)
    }
    if (inside.length === grabbed.size) return
    this.#port.outsidePress?.({ document: doc, grabbed: Array.from(grabbed), inside })
  }

  #containsTarget(connectionGen: number, doc: Document, target: EventTarget | null): boolean {
    if (!target) return false
    const node = target as Node
    for (const popup of this.#popups.values()) {
      if (popup.connectionGen !== connectionGen) continue
      if (popup.root.ownerDocument !== doc) continue
      if (popup.root.contains(node)) return true
    }
    return false
  }

  retireDocument(doc: Document): void {
    const entry = this.#overlays.get(doc)
    if (!entry || entry.isMain) return
    this.#overlays.delete(doc)
    entry.abort.abort()
    const active = doc.activeElement
    const grabbed = new Set<number>()
    for (const popup of this.#popups.values()) {
      if (popup.root.ownerDocument !== doc && popup.root.parentElement !== entry.overlay) continue
      popup.place = null
      if (!active || !popup.root.contains(active)) popup.root.hidden = true
      if (popup.grabbed) grabbed.add(popup.connectionGen)
    }
    // Never remove a focused subtree in a dying WebKit document during pagehide.
    if (!active || !entry.overlay.contains(active)) entry.overlay.remove()
    if (grabbed.size > 0) this.#port.documentRetired?.(doc, Array.from(grabbed))
  }
}
