import type {
  DisplayFormatValue,
  DisplayHost,
  DisplayHostGroupUpdate,
  DisplayHostShmFrame,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../session/wayland'
import { DEFAULT_OUTPUT_CONFIG, type OutputConfig, type ToplevelStateSnapshot } from './ports'
import { WlPointerButtonState } from './protocol/enums'
import {
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
} from './worker-protocol'

const BrowserButton = {
  Primary: 0,
  Auxiliary: 1,
  Secondary: 2,
  Back: 3,
  Forward: 4,
} as const

const LinuxButton = {
  Left: 0x110,
  Right: 0x111,
  Middle: 0x112,
  Side: 0x113,
  Extra: 0x114,
} as const

const FULL_REFRESH_CODE = 'full-refresh-required'
const CASCADE_STEP_PX = 28
const CASCADE_ORIGIN_X = 48
const CASCADE_ORIGIN_Y = 36

export interface WorkerPort {
  onmessage: ((event: MessageEvent<WorkerOutMessage>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: WorkerInMessage, transfer?: Transferable[]): void
  terminate(): void
}

export interface CompositorHostOptions {
  readonly container: HTMLElement
  readonly wayland: WaylandRuntimePort
  readonly output?: Partial<OutputConfig>
  readonly createWorker?: () => WorkerPort
  readonly onWindowCountChange?: (count: number) => void
  readonly onError?: (message: string) => void
}

interface MountedSurface {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly canvas: HTMLCanvasElement
  readonly displaySurface: DisplayHostSurface
}

interface MountedWindow {
  readonly key: string
  readonly connectionGen: number
  readonly toplevelId: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly root: HTMLElement
  readonly titleEl: HTMLElement
  readonly surfaceHost: HTMLElement
  readonly subCanvases: Map<string, HTMLElement>
  mapped: boolean
}

function surfaceKey(connectionGen: number, surfaceId: number, incarnation: number): string {
  return `${connectionGen}:${surfaceId}:${incarnation}`
}

function toplevelKey(connectionGen: number, toplevelId: number): string {
  return `${connectionGen}:${toplevelId}`
}

function mapPointerButton(button: number): number | null {
  switch (button) {
    case BrowserButton.Primary:
      return LinuxButton.Left
    case BrowserButton.Auxiliary:
      return LinuxButton.Middle
    case BrowserButton.Secondary:
      return LinuxButton.Right
    case BrowserButton.Back:
      return LinuxButton.Side
    case BrowserButton.Forward:
      return LinuxButton.Extra
    default:
      return null
  }
}

function toShmFrame(payload: SurfaceCommitPayload): DisplayHostShmFrame | null {
  if (!payload.pixels) return null
  const format = payload.format as DisplayFormatValue
  if (payload.fullFrame) {
    return {
      width: payload.bufferWidth,
      height: payload.bufferHeight,
      format,
      pixels: payload.pixels,
      stride: payload.bufferWidth * 4,
    }
  }
  return {
    width: payload.bufferWidth,
    height: payload.bufferHeight,
    format,
    pixels: payload.pixels,
    packedRects: payload.packedRects,
  }
}

function isFullRefreshError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === FULL_REFRESH_CODE
  )
}

export class CompositorHost {
  readonly #container: HTMLElement
  readonly #wayland: WaylandRuntimePort
  readonly #worker: WorkerPort
  readonly #onWindowCountChange?: (count: number) => void
  readonly #onError?: (message: string) => void
  readonly #windows = new Map<string, MountedWindow>()
  readonly #windowBySurface = new Map<string, MountedWindow>()
  readonly #parentWindowBySubsurface = new Map<string, MountedWindow>()
  readonly #surfaces = new Map<string, MountedSurface>()
  readonly #presentChains = new Map<string, Promise<void>>()
  #displayPromise: Promise<DisplayHost> | null = null
  #display: DisplayHost | null = null
  #frameNeeded = false
  #rafId: number | null = null
  #cascadeIndex = 0
  #disposed = false

  constructor(options: CompositorHostOptions) {
    this.#container = options.container
    this.#wayland = options.wayland
    this.#onWindowCountChange = options.onWindowCountChange
    this.#onError = options.onError
    const createWorker =
      options.createWorker ??
      (() => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }))
    this.#worker = createWorker()
    this.#worker.onmessage = (event) => {
      this.#handleWorkerMessage(event.data)
    }
    this.#worker.onerror = (event) => {
      this.#onError?.(event.message || 'Compositor worker error')
    }
    const output: OutputConfig = {
      ...DEFAULT_OUTPUT_CONFIG,
      width: Math.max(1, Math.round(options.output?.width ?? window.innerWidth)),
      height: Math.max(1, Math.round(options.output?.height ?? window.innerHeight)),
      scale: Math.max(1, Math.round(options.output?.scale ?? window.devicePixelRatio ?? 1)),
      ...options.output,
    }
    this.#worker.postMessage(
      {
        type: WorkerInType.Init,
        listenerPort: options.wayland.listenerPort,
        readRectsPort: options.wayland.readRectsPort,
        output,
      },
      [options.wayland.listenerPort, options.wayland.readRectsPort],
    )
  }

  get windowCount(): number {
    let count = 0
    for (const win of this.#windows.values()) {
      if (win.mapped) count++
    }
    return count
  }

  get surfaceCount(): number {
    return this.#surfaces.size
  }

  updateOutput(output: Partial<OutputConfig>): void {
    if (this.#disposed) return
    this.#worker.postMessage({ type: WorkerInType.OutputUpdate, output })
  }

  closeToplevel(connectionGen: number, toplevelId: number): void {
    if (this.#disposed) return
    this.#worker.postMessage({ type: WorkerInType.CloseToplevel, connectionGen, toplevelId })
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId)
      this.#rafId = null
    }
    this.#frameNeeded = false
    try {
      this.#worker.postMessage({ type: WorkerInType.Dispose })
    } catch {
      // Worker may already be terminated.
    }
    this.#worker.onmessage = null
    this.#worker.onerror = null
    this.#worker.terminate()
    for (const surface of this.#surfaces.values()) {
      surface.displaySurface.unmap()
      surface.displaySurface.dispose()
    }
    this.#surfaces.clear()
    for (const win of this.#windows.values()) {
      win.root.remove()
    }
    this.#windows.clear()
    this.#windowBySurface.clear()
    this.#parentWindowBySubsurface.clear()
    this.#presentChains.clear()
    this.#onWindowCountChange?.(0)
  }

  #handleWorkerMessage(msg: WorkerOutMessage): void {
    if (this.#disposed) return
    switch (msg.type) {
      case WorkerOutType.Ready:
        return
      case WorkerOutType.ToplevelRegistered:
        this.#registerToplevel(msg.snapshot)
        return
      case WorkerOutType.ToplevelUpdated:
        this.#updateToplevel(msg.snapshot)
        return
      case WorkerOutType.ToplevelUnmapped:
        this.#unmapToplevel(msg.connectionGen, msg.toplevelId)
        return
      case WorkerOutType.SurfaceCommit:
        this.#enqueueSurfaceCommit(msg.payload)
        return
      case WorkerOutType.SurfaceTreeCommit:
        this.#enqueueTreeCommit(msg.group, msg.revision, msg.updates)
        return
      case WorkerOutType.CursorUpdated:
        return
      case WorkerOutType.ClientDisconnected:
        this.#cleanupClient(msg.connectionGen)
        return
      case WorkerOutType.Error:
        this.#onError?.(msg.message)
        return
    }
  }

  #registerToplevel(snapshot: ToplevelStateSnapshot): void {
    const key = toplevelKey(snapshot.connectionGen, snapshot.toplevelId)
    if (this.#windows.has(key)) return
    const root = document.createElement('section')
    root.className = 'wayland-window'
    root.dataset.connection = String(snapshot.connectionGen)
    root.dataset.toplevel = String(snapshot.toplevelId)
    root.dataset.surface = String(snapshot.surfaceId)
    if (snapshot.appId) root.dataset.appId = snapshot.appId
    root.hidden = true
    const offset = (this.#cascadeIndex++ % 8) * CASCADE_STEP_PX
    root.style.left = `${CASCADE_ORIGIN_X + offset}px`
    root.style.top = `${CASCADE_ORIGIN_Y + offset}px`

    const bar = document.createElement('header')
    bar.className = 'wayland-titlebar'
    const titleEl = document.createElement('span')
    titleEl.className = 'wayland-title'
    titleEl.textContent = snapshot.title || snapshot.appId || 'Wayland Window'
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'wayland-close'
    closeBtn.setAttribute('aria-label', 'Close window')
    closeBtn.textContent = '×'
    closeBtn.addEventListener('click', () => {
      this.closeToplevel(snapshot.connectionGen, snapshot.toplevelId)
    })
    bar.append(titleEl, closeBtn)

    const surfaceHost = document.createElement('div')
    surfaceHost.className = 'wayland-surface-host'
    root.append(bar, surfaceHost)
    this.#container.append(root)

    const win: MountedWindow = {
      key,
      connectionGen: snapshot.connectionGen,
      toplevelId: snapshot.toplevelId,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      root,
      titleEl,
      surfaceHost,
      subCanvases: new Map(),
      mapped: false,
    }
    this.#windows.set(key, win)
    const surfKey = surfaceKey(
      snapshot.connectionGen,
      snapshot.surfaceId,
      snapshot.surfaceIncarnation,
    )
    this.#windowBySurface.set(surfKey, win)
  }

  #updateToplevel(snapshot: ToplevelStateSnapshot): void {
    const win = this.#windows.get(toplevelKey(snapshot.connectionGen, snapshot.toplevelId))
    if (!win) return
    win.titleEl.textContent = snapshot.title || snapshot.appId || 'Wayland Window'
    if (snapshot.appId) win.root.dataset.appId = snapshot.appId
  }

  #unmapToplevel(connectionGen: number, toplevelId: number): void {
    const key = toplevelKey(connectionGen, toplevelId)
    const win = this.#windows.get(key)
    if (!win) return
    const surfKey = surfaceKey(win.connectionGen, win.surfaceId, win.surfaceIncarnation)
    this.#disposeSurface(surfKey)
    for (const subKey of win.subCanvases.keys()) {
      this.#disposeSurface(subKey)
      this.#parentWindowBySubsurface.delete(subKey)
    }
    win.subCanvases.clear()
    win.root.remove()
    this.#windows.delete(key)
    this.#windowBySurface.delete(surfKey)
    this.#onWindowCountChange?.(this.windowCount)
  }

  #cleanupClient(connectionGen: number): void {
    for (const win of Array.from(this.#windows.values())) {
      if (win.connectionGen === connectionGen) {
        this.#unmapToplevel(win.connectionGen, win.toplevelId)
      }
    }
    const prefix = `${connectionGen}:`
    for (const key of Array.from(this.#surfaces.keys())) {
      if (key.startsWith(prefix)) this.#disposeSurface(key)
    }
    for (const key of Array.from(this.#presentChains.keys())) {
      if (key.startsWith(prefix)) this.#presentChains.delete(key)
    }
  }

  #enqueueSurfaceCommit(payload: SurfaceCommitPayload): void {
    const key = surfaceKey(payload.connectionGen, payload.surfaceId, payload.surfaceIncarnation)
    const prev = this.#presentChains.get(key) ?? Promise.resolve()
    const next = prev.then(() => this.#applySurfaceCommit(payload)).catch(() => {})
    this.#presentChains.set(key, next)
  }

  #enqueueTreeCommit(
    group: number,
    revision: number,
    updates: readonly SurfaceCommitPayload[],
  ): void {
    const root = updates[0]
    if (!root) return
    const key = surfaceKey(root.connectionGen, root.surfaceId, root.surfaceIncarnation)
    const prev = this.#presentChains.get(key) ?? Promise.resolve()
    const next = prev.then(() => this.#applyTreeCommit(group, revision, updates)).catch(() => {})
    this.#presentChains.set(key, next)
  }

  async #applySurfaceCommit(payload: SurfaceCommitPayload): Promise<void> {
    if (this.#disposed) return
    const key = surfaceKey(payload.connectionGen, payload.surfaceId, payload.surfaceIncarnation)
    const win = this.#windowBySurface.get(key)
    const parentWin = win ? undefined : this.#parentWindowBySubsurface.get(key)
    if (win) this.#trackSubsurfaces(win, payload)
    if (payload.unmapped) {
      this.#unmapSurface(key, win)
      return
    }
    if (payload.hasFrameCallbacks) this.#scheduleFrameTick()
    const frame = toShmFrame(payload)
    if (!frame) return
    const surface = await this.#ensureMountedSurface(payload, win, parentWin)
    if (!surface || this.#disposed) return
    this.#syncSurfaceGeometry(surface, payload, win)
    if (win) this.#layoutSubsurfaces(win, payload)
    try {
      await surface.displaySurface.presentShm(frame)
    } catch (error) {
      this.#handlePresentError(error, [payload], payload.hasFrameCallbacks)
      return
    }
    if (win && !win.mapped) {
      win.mapped = true
      win.root.hidden = false
      this.#onWindowCountChange?.(this.windowCount)
    }
    if (payload.hasFrameCallbacks) this.#scheduleFrameTick()
  }

  async #applyTreeCommit(
    group: number,
    revision: number,
    updates: readonly SurfaceCommitPayload[],
  ): Promise<void> {
    if (this.#disposed || updates.length === 0) return
    const rootPayload = updates[0]!
    const rootKey = surfaceKey(
      rootPayload.connectionGen,
      rootPayload.surfaceId,
      rootPayload.surfaceIncarnation,
    )
    const win = this.#windowBySurface.get(rootKey)
    const display = await this.#ensureDisplay()
    if (this.#disposed) return

    const groupUpdates: DisplayHostGroupUpdate[] = []
    let wantsFrame = false
    for (let i = 0; i < updates.length; i++) {
      const payload = updates[i]!
      if (payload.hasFrameCallbacks) wantsFrame = true
      const key = surfaceKey(payload.connectionGen, payload.surfaceId, payload.surfaceIncarnation)
      if (payload.unmapped) {
        this.#unmapSurface(key, i === 0 ? win : undefined)
        continue
      }
      const frame = toShmFrame(payload)
      if (!frame) continue
      const surface = await this.#ensureMountedSurface(payload, i === 0 ? win : undefined, win)
      if (!surface || this.#disposed) return
      this.#syncSurfaceGeometry(surface, payload, i === 0 ? win : undefined)
      groupUpdates.push({ surface: surface.displaySurface, frame })
    }
    if (win) {
      this.#trackSubsurfaces(win, rootPayload)
      this.#layoutSubsurfaces(win, rootPayload)
    }
    if (groupUpdates.length > 0) {
      try {
        await display.stageRevision(group, revision, groupUpdates)
      } catch (error) {
        this.#handlePresentError(error, updates, wantsFrame)
        return
      }
      if (win && !win.mapped) {
        win.mapped = true
        win.root.hidden = false
        this.#onWindowCountChange?.(this.windowCount)
      }
    }
    if (wantsFrame) this.#scheduleFrameTick()
  }

  #handlePresentError(
    error: unknown,
    payloads: readonly SurfaceCommitPayload[],
    wantsFrame: boolean,
  ): void {
    if (!isFullRefreshError(error)) {
      this.#onError?.(error instanceof Error ? error.message : String(error))
      return
    }
    for (const payload of payloads) {
      this.#worker.postMessage({
        type: WorkerInType.SurfaceFullRefresh,
        connectionGen: payload.connectionGen,
        surfaceId: payload.surfaceId,
        surfaceIncarnation: payload.surfaceIncarnation,
      })
    }
    if (wantsFrame) this.#scheduleFrameTick()
  }

  #unmapSurface(key: string, win?: MountedWindow): void {
    const mounted = this.#surfaces.get(key)
    if (mounted) mounted.displaySurface.unmap()
    if (win && win.mapped) {
      win.mapped = false
      win.root.hidden = true
      this.#onWindowCountChange?.(this.windowCount)
    }
  }

  async #ensureDisplay(): Promise<DisplayHost> {
    if (this.#display) return this.#display
    this.#displayPromise ??= this.#wayland.openDisplay().then((display) => {
      this.#display = display
      return display
    })
    return this.#displayPromise
  }

  async #ensureMountedSurface(
    payload: SurfaceCommitPayload,
    ownerWindow?: MountedWindow,
    parentWindow?: MountedWindow,
  ): Promise<MountedSurface | null> {
    const key = surfaceKey(payload.connectionGen, payload.surfaceId, payload.surfaceIncarnation)
    const existing = this.#surfaces.get(key)
    if (existing) return existing
    const hostWindow = ownerWindow ?? parentWindow
    if (!hostWindow) return null
    const display = await this.#ensureDisplay()
    if (this.#disposed) return null
    const again = this.#surfaces.get(key)
    if (again) return again

    const canvas = document.createElement('canvas')
    canvas.className = ownerWindow ? 'wayland-canvas' : 'wayland-subsurface-canvas'
    canvas.dataset.surface = String(payload.surfaceId)
    canvas.style.width = `${Math.max(1, payload.logicalWidth)}px`
    canvas.style.height = `${Math.max(1, payload.logicalHeight)}px`
    if (ownerWindow) {
      hostWindow.surfaceHost.append(canvas)
    } else {
      hostWindow.surfaceHost.append(canvas)
      hostWindow.subCanvases.set(key, canvas)
    }
    this.#bindPointerEvents(canvas, payload.connectionGen, payload.surfaceId)
    const displaySurface = display.createSurface(canvas, { imageId: payload.connectionGen })
    const mounted: MountedSurface = {
      key,
      connectionGen: payload.connectionGen,
      surfaceId: payload.surfaceId,
      surfaceIncarnation: payload.surfaceIncarnation,
      canvas,
      displaySurface,
    }
    this.#surfaces.set(key, mounted)
    return mounted
  }

  #syncSurfaceGeometry(
    mounted: MountedSurface,
    payload: SurfaceCommitPayload,
    ownerWindow?: MountedWindow,
  ): void {
    const width = Math.max(1, payload.logicalWidth)
    const height = Math.max(1, payload.logicalHeight)
    mounted.canvas.style.width = `${width}px`
    mounted.canvas.style.height = `${height}px`
    if (ownerWindow) {
      ownerWindow.surfaceHost.style.width = `${width}px`
      ownerWindow.surfaceHost.style.height = `${height}px`
    }
  }

  #trackSubsurfaces(win: MountedWindow, rootPayload: SurfaceCommitPayload): void {
    const all = rootPayload.subsurfacesBelow.concat(rootPayload.subsurfacesAbove)
    for (const sub of all) {
      const subKey = surfaceKey(rootPayload.connectionGen, sub.surfaceId, sub.incarnation)
      this.#parentWindowBySubsurface.set(subKey, win)
    }
  }

  #layoutSubsurfaces(win: MountedWindow, rootPayload: SurfaceCommitPayload): void {
    const place = (
      list: SurfaceCommitPayload['subsurfacesBelow'],
      startZ: number,
      step: number,
    ) => {
      let z = startZ
      for (const sub of list) {
        const el = win.subCanvases.get(
          surfaceKey(rootPayload.connectionGen, sub.surfaceId, sub.incarnation),
        )
        if (!el) continue
        el.style.left = `${sub.x}px`
        el.style.top = `${sub.y}px`
        el.style.zIndex = String(z)
        z += step
      }
    }
    place(rootPayload.subsurfacesBelow, -1, -1)
    place(rootPayload.subsurfacesAbove, 1, 1)
  }

  #bindPointerEvents(canvas: HTMLCanvasElement, connectionGen: number, surfaceId: number): void {
    const coords = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect()
      return { x: event.clientX - rect.left, y: event.clientY - rect.top }
    }
    canvas.addEventListener('pointerenter', (event) => {
      const pos = coords(event)
      this.#worker.postMessage({
        type: WorkerInType.PointerEnter,
        connectionGen,
        surfaceId,
        x: pos.x,
        y: pos.y,
      })
    })
    canvas.addEventListener('pointermove', (event) => {
      const pos = coords(event)
      this.#worker.postMessage({
        type: WorkerInType.PointerMotion,
        connectionGen,
        timeMs: Math.round(event.timeStamp),
        x: pos.x,
        y: pos.y,
      })
    })
    const sendButton = (event: PointerEvent, state: number) => {
      const button = mapPointerButton(event.button)
      if (button === null) return
      this.#worker.postMessage({
        type: WorkerInType.PointerButton,
        connectionGen,
        timeMs: Math.round(event.timeStamp),
        button,
        state,
      })
    }
    canvas.addEventListener('pointerdown', (event) => {
      sendButton(event, WlPointerButtonState.Pressed)
    })
    canvas.addEventListener('pointerup', (event) => {
      sendButton(event, WlPointerButtonState.Released)
    })
    canvas.addEventListener('pointerleave', () => {
      this.#worker.postMessage({ type: WorkerInType.PointerLeave, connectionGen, surfaceId })
    })
  }

  #disposeSurface(key: string): void {
    const mounted = this.#surfaces.get(key)
    if (!mounted) return
    this.#surfaces.delete(key)
    mounted.displaySurface.unmap()
    mounted.displaySurface.dispose()
    mounted.canvas.remove()
  }

  #scheduleFrameTick(): void {
    this.#frameNeeded = true
    if (this.#rafId !== null || this.#disposed) return
    this.#rafId = requestAnimationFrame((timestamp) => {
      this.#rafId = null
      if (this.#disposed || !this.#frameNeeded) return
      this.#frameNeeded = false
      this.#worker.postMessage({ type: WorkerInType.FrameTick, timestampMs: Math.round(timestamp) })
    })
  }
}
