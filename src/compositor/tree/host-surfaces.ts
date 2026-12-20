import type { DisplayHost, WaylandRuntimePort } from '../../session/wayland'
import type { GpuHost } from '../gpu-host'
import {
  createSurfaceCanvas,
  SurfaceRebinder,
  type ArrivedCommit,
  type MountedSurface,
  type PresentedSurface,
  type SurfaceName,
  type TreeCommit,
} from '../mounted-surface'
import type { SurfaceCommitPayload } from '../worker-protocol'
import { isFullRefreshError, keyOf, toShmFrame } from './host-helpers'
import { CommitFrame, type Placement, type SurfaceTrees } from './surface-tree'

export interface HostSurfacesCallbacks {
  readonly mainDocument: Document
  readonly wayland: Pick<WaylandRuntimePort, 'openDisplay'>
  readonly gpu: Pick<GpuHost, 'commit' | 'removeSurface'>
  readonly trees: SurfaceTrees<HTMLElement>
  readonly isDisposed: () => boolean
  readonly isDocumentLive: (doc: Document) => boolean
  readonly onCanvasDetached: (canvas: HTMLCanvasElement) => void
  readonly requestFullRefresh: (surface: SurfaceName) => void
  readonly scheduleFrameTick: () => void
  readonly onFitRoots: (commits: readonly ArrivedCommit[]) => void
  readonly onResolveUnmappedRoots: (arrivals: readonly ArrivedCommit[]) => Promise<void>
  readonly onArriveInRoot: (arrival: ArrivedCommit) => void
  readonly onMapRoot: (key: string) => void
  readonly onSurfaceUnmapped: (key: string) => void
  readonly onError?: (message: string) => void
}

/**
 * Owns mounted display surfaces, lazy display opening, SHM/WebGPU commit presentation,
 * and cross-document canvas sink rebinding for `CompositorHost`.
 */
export class HostSurfaces {
  readonly #callbacks: HostSurfacesCallbacks
  /** A canvas belongs to its surface: it outlives the window that shows it. */
  readonly #surfaces = new Map<string, MountedSurface>()
  readonly #rebinder: SurfaceRebinder
  #displayPromise: Promise<DisplayHost> | null = null
  #display: DisplayHost | null = null

  constructor(callbacks: HostSurfacesCallbacks) {
    this.#callbacks = callbacks
    this.#rebinder = new SurfaceRebinder({
      isDisposed: callbacks.isDisposed,
      isDocumentLive: callbacks.isDocumentLive,
      placementOf: (key) => callbacks.trees.placementOf(key),
      requestFullRefresh: callbacks.requestFullRefresh,
      onCanvasDetached: callbacks.onCanvasDetached,
      onError: callbacks.onError,
    })
  }

  get count(): number {
    return this.#surfaces.size
  }

  get(key: string): MountedSurface | undefined {
    return this.#surfaces.get(key)
  }

  canvasOf(key: string): HTMLCanvasElement | undefined {
    return this.#surfaces.get(key)?.canvas
  }

  hasPendingRebind(key: string): boolean {
    return this.#rebinder.hasPending(key)
  }

  place(key: string, placement: Placement<HTMLElement>): void {
    const mounted = this.#surfaces.get(key)
    if (mounted) this.#rebinder.place(mounted, placement)
  }

  async ensureDisplay(): Promise<DisplayHost> {
    if (this.#display) return this.#display
    this.#displayPromise ??= this.#callbacks.wayland.openDisplay().then((display) => {
      this.#display = display
      return display
    })
    return this.#displayPromise
  }

  /** The surface's canvas, unless the surface has gone by the time the display is open. */
  async mount(name: SurfaceName): Promise<MountedSurface | null> {
    const key = keyOf(name)
    const existing = this.#surfaces.get(key)
    if (existing) return existing
    const display = await this.ensureDisplay()
    if (this.#callbacks.isDisposed() || !this.#callbacks.trees.isLive(key)) return null
    const again = this.#surfaces.get(key)
    if (again) return again

    const { connectionGen, surfaceId, surfaceIncarnation } = name
    const placement = this.#callbacks.trees.placementOf(key)
    const rootDoc = placement.root?.ownerDocument
    const initialDoc =
      rootDoc && this.#callbacks.isDocumentLive(rootDoc) ? rootDoc : this.#callbacks.mainDocument
    const canvas = createSurfaceCanvas(initialDoc, surfaceId)
    const mounted: MountedSurface = {
      key,
      connectionGen,
      surfaceId,
      surfaceIncarnation,
      canvas,
      displaySurface: display.createSurface(canvas, { imageId: connectionGen }),
      disposed: false,
    }
    this.#surfaces.set(key, mounted)
    this.#rebinder.place(mounted, this.#callbacks.trees.placementOf(key))
    return mounted
  }

  mountedInRoot(root: HTMLElement): MountedSurface[] {
    const list: MountedSurface[] = []
    for (const key of this.#callbacks.trees.keysInRoot(root)) {
      const surface = this.#surfaces.get(key)
      if (surface && !surface.disposed) list.push(surface)
    }
    return list
  }

  adoptRoot(
    container: HTMLElement,
    surfaceHost: HTMLElement,
    targetDoc: Document,
    rootKey: string,
  ): Promise<boolean> {
    return this.#rebinder.adoptRoot(
      container,
      surfaceHost,
      targetDoc,
      rootKey,
      (root) => this.mountedInRoot(root),
      (key) => this.#surfaces.has(key),
    )
  }

  async applySurfaceCommit(payload: SurfaceCommitPayload): Promise<void> {
    this.#callbacks.trees.announce(keyOf(payload))
    if (payload.hasFrameCallbacks) this.#callbacks.scheduleFrameTick()
    const presented = await this.#applyUpdate([payload], ([only]) =>
      only!.surface.displaySurface.presentShm(only!.frame),
    )
    if (presented && payload.hasFrameCallbacks) this.#callbacks.scheduleFrameTick()
  }

  /** Answers the tree's frame callbacks after its turn, whatever became of it. */
  async applyTreeCommit({ commitId, group, updates }: TreeCommit): Promise<void> {
    for (const payload of updates) this.#callbacks.trees.announce(keyOf(payload))
    try {
      const display = await this.ensureDisplay()
      await this.#applyUpdate(updates, (presented) => {
        const frames = presented.map(({ surface, frame }) => ({
          surface: surface.displaySurface,
          frame,
        }))
        return display.stageRevision(group, commitId, frames)
      })
    } finally {
      if (updates.some((payload) => payload.hasFrameCallbacks)) this.#callbacks.scheduleFrameTick()
    }
  }

  disposeSurface(key: string): void {
    this.#callbacks.gpu.removeSurface(key)
    this.#callbacks.trees.forget(key)
    this.#rebinder.forget(key)
    const mounted = this.#surfaces.get(key)
    if (!mounted) return
    this.#surfaces.delete(key)
    mounted.disposed = true
    this.#callbacks.onCanvasDetached(mounted.canvas)
    mounted.displaySurface.unmap()
    mounted.displaySurface.dispose()
    this.#rebinder.detach(mounted.canvas)
  }

  disposeConnection(connectionGen: number): void {
    for (const mounted of Array.from(this.#surfaces.values())) {
      if (mounted.connectionGen === connectionGen) this.disposeSurface(mounted.key)
    }
  }

  disposeAll(): void {
    this.#rebinder.dispose()
    for (const surface of this.#surfaces.values()) {
      surface.disposed = true
      surface.displaySurface.unmap()
      surface.displaySurface.dispose()
    }
    this.#surfaces.clear()
  }

  /**
   * Applies the commits of one update. All waiting comes first: the places and sizes then change in
   * one go, and `present` takes the pixels at once. Returns whether there were any, and the page
   * shows them.
   */
  async #applyUpdate(
    updates: readonly SurfaceCommitPayload[],
    present: (surfaces: readonly PresentedSurface[]) => Promise<unknown>,
  ): Promise<boolean> {
    const arrivals = await Promise.all(updates.map((payload) => this.#receive(payload)))
    if (this.#callbacks.isDisposed()) return false
    const presented = arrivals.flatMap((arrival) => this.#takeCommit(arrival) ?? [])
    this.#callbacks.onFitRoots(arrivals)
    await this.#callbacks.onResolveUnmappedRoots(arrivals)
    if (this.#callbacks.isDisposed()) return false
    for (const arrival of arrivals) this.#callbacks.onArriveInRoot(arrival)
    const recovering = this.#rebinder.recoverCommits(
      arrivals.map(({ key }) => key),
      (key) => this.#surfaces.get(key),
      (root) => this.#callbacks.trees.keysInRoot(root),
    )
    if (recovering) {
      await recovering
      if (this.#callbacks.isDisposed()) return false
    }
    const ready = presented.filter(({ surface }) => this.#rebinder.canPresent(surface))
    if (ready.length === 0) return false
    try {
      await present(ready)
    } catch (error) {
      this.#handlePresentError(error, ready)
      return false
    }
    for (const { key } of arrivals) this.#callbacks.onMapRoot(key)
    return true
  }

  /** Waits for a canvas for the commit's pixels, or for its WebGPU frame to be on screen. */
  async #receive(payload: SurfaceCommitPayload): Promise<ArrivedCommit> {
    const key = keyOf(payload)
    if (payload.gpu) {
      const isShown = await this.#callbacks.gpu.commit(payload)
      return { key, payload, frame: isShown ? CommitFrame.Arrived : CommitFrame.Missing }
    }
    if (payload.pixels) {
      const hasCanvas = this.#surfaces.has(key) || (await this.mount(payload)) !== null
      return { key, payload, frame: hasCanvas ? CommitFrame.Arrived : CommitFrame.Missing }
    }
    return { key, payload, frame: payload.frameMissing ? CommitFrame.Missing : CommitFrame.None }
  }

  /**
   * Applies all of a commit but its pixels, and returns those if there are any to show. The frame
   * of a closed window or popup is dropped, because its canvas is about to go.
   */
  #takeCommit({ key, payload, frame }: ArrivedCommit): PresentedSurface | null {
    if (!this.#callbacks.trees.commit(key, payload)) return null
    if (payload.unmapped) {
      this.#surfaces.get(key)?.displaySurface.unmap()
      this.#callbacks.onSurfaceUnmapped(key)
      return null
    }
    this.#callbacks.trees.draw(key, frame, {
      width: payload.logicalWidth,
      height: payload.logicalHeight,
      windowGeometry: payload.windowGeometry,
    })
    const surface = this.#surfaces.get(key)
    const pixels = toShmFrame(payload)
    return surface && pixels ? { payload, surface, frame: pixels } : null
  }

  /**
   * A present the compositor cancelled by disposing one of its surfaces is no error. Whatever
   * the reason, the surfaces that stay lost a frame, so their next one uploads in full.
   */
  #handlePresentError(error: unknown, presented: readonly PresentedSurface[]): void {
    const staying = presented.filter(({ surface }) => !surface.disposed)
    const cancelled = staying.length < presented.length
    if (!cancelled && !isFullRefreshError(error)) {
      this.#callbacks.onError?.(error instanceof Error ? error.message : String(error))
    }
    for (const { payload } of staying) {
      this.#callbacks.requestFullRefresh(payload)
    }
  }
}
