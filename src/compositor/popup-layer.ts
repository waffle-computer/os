import type { PopupStateSnapshot, Rect } from './ports'

export interface MountedPopup {
  readonly key: string
  readonly connectionGen: number
  readonly popupId: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly parentSurfaceId: number | null
  readonly root: HTMLElement
  geometry: Rect
  grabbed: boolean
  mapped: boolean
}

function popupKey(connectionGen: number, popupId: number): string {
  return `${connectionGen}:${popupId}`
}

export class PopupLayer {
  readonly #overlay: HTMLElement
  readonly #popups = new Map<string, MountedPopup>()
  readonly #bySurface = new Map<string, MountedPopup>()
  readonly #abort = new AbortController()
  readonly #onDismiss: (connectionGen: number) => void
  readonly #getFocusedConnectionGen: () => number | null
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
    getFocusedConnectionGen: () => number | null,
    onDismiss: (connectionGen: number) => void,
  ) {
    this.#resolveParentOrigin = resolveParentOrigin
    this.#getFocusedConnectionGen = getFocusedConnectionGen
    this.#onDismiss = onDismiss
    const overlay = hostRoot.ownerDocument.createElement('div')
    overlay.className = 'wos-popup-layer'
    hostRoot.append(overlay)
    this.#overlay = overlay

    const doc = hostRoot.ownerDocument
    doc.addEventListener(
      'pointerdown',
      (event) => {
        const grabbedGen = this.#activeGrabbedConnection()
        if (grabbedGen === null) return
        const target = event.target as Node | null
        if (target && this.#overlay.contains(target)) return
        this.#onDismiss(grabbedGen)
      },
      { signal: this.#abort.signal, capture: true },
    )
    doc.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape') return
        const grabbedGen = this.#activeGrabbedConnection()
        if (grabbedGen === null) return
        event.preventDefault()
        event.stopPropagation()
        this.#onDismiss(grabbedGen)
      },
      { signal: this.#abort.signal, capture: true },
    )
    doc.addEventListener(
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
      existing.geometry = snapshot.geometry
      existing.grabbed = snapshot.grabbed
      this.#positionPopup(existing)
      return existing
    }
    const root = this.#overlay.ownerDocument.createElement('div')
    root.className = 'wayland-popup'
    root.dataset.connection = String(snapshot.connectionGen)
    root.dataset.popup = String(snapshot.popupId)
    root.dataset.surface = String(snapshot.surfaceId)
    root.hidden = true
    this.#overlay.append(root)
    const mounted: MountedPopup = {
      key,
      connectionGen: snapshot.connectionGen,
      popupId: snapshot.popupId,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      parentSurfaceId: snapshot.parentSurfaceId,
      root,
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

  markMapped(popup: MountedPopup, mapped: boolean): void {
    popup.mapped = mapped
    popup.root.hidden = !mapped
    if (mapped) this.#positionPopup(popup)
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

  #activeGrabbedConnection(): number | null {
    const focusedGen = this.#getFocusedConnectionGen()
    if (focusedGen === null) return null
    for (const popup of this.#popups.values()) {
      if (popup.connectionGen === focusedGen && popup.grabbed) return focusedGen
    }
    return null
  }

  #positionPopup(popup: MountedPopup): void {
    const origin = this.#resolveParentOrigin(popup.connectionGen, popup.parentSurfaceId)
    popup.root.style.left = `${Math.round(origin.x + popup.geometry.x)}px`
    popup.root.style.top = `${Math.round(origin.y + popup.geometry.y)}px`
    popup.root.style.width = `${Math.max(1, Math.round(popup.geometry.width))}px`
    popup.root.style.height = `${Math.max(1, Math.round(popup.geometry.height))}px`
  }
}
