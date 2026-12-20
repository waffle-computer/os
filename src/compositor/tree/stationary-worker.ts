import type { WaylandConnection } from '../connection'
import { ObjectIdRange } from '../objects'
import type { SurfaceCommitEvent, ToplevelRegistration, ToplevelStateSnapshot } from '../ports'
import { WlDisplayError, WlOutputTransform, WlShmFormat } from '../protocol/enums'
import { SurfaceRole, type SurfaceState } from '../surface'
import { ProtocolError } from '../wire'
import {
  StationaryPhase,
  WorkerOutType,
  type StationaryProbe,
  type SurfaceCommitPayload,
} from '../worker-protocol'
import type { WorkerEmit } from '../worker-session'

const MAX_DIMENSION = 4096
export const NORMAL_SCALE = 1

type ProbeSurface = StationaryProbe['surfaces'][number]

function identify({
  connectionGen,
  surfaceId,
  surfaceIncarnation,
  commitSeq,
}: ProbeSurface): ProbeSurface {
  return { connectionGen, surfaceId, surfaceIncarnation, commitSeq }
}

function pixelBytes(total: number, payload: SurfaceCommitPayload): number {
  return total + (payload.pixels?.byteLength ?? 0)
}

/** Only for the isolated run. A disconnected socket cannot pass its eligibility to another. */
export class StationaryWorker {
  readonly #emit: WorkerEmit
  readonly #sizes = new WeakMap<
    SurfaceState,
    { incarnation: number; width: number; height: number }
  >()
  #accepted = false

  constructor(emit: WorkerEmit) {
    this.#emit = emit
  }

  accept(graphicsEligible?: boolean): boolean {
    if (this.#accepted || graphicsEligible === true) return false
    this.#accepted = true
    return true
  }

  #error(reason: string): ProtocolError {
    const message = `Stationary session refused ${reason}`
    this.#emit({ type: WorkerOutType.Error, message })
    return new ProtocolError(ObjectIdRange.DisplayId, WlDisplayError.Implementation, message)
  }

  /** Called synchronously during request dispatch, where ProtocolError closes the client. */
  reject(reason: string): never {
    throw this.#error(reason)
  }

  window(snapshot: ToplevelStateSnapshot): void {
    if (snapshot.parentToplevelId !== null) this.reject('a transient window')
    if (snapshot.minHeight || snapshot.maxHeight || snapshot.minWidth || snapshot.maxWidth)
      this.reject('size constraints')
  }

  register(registration: ToplevelRegistration): void {
    this.window(registration)
    if (registration.stateReply || Object.values(registration.requested).some(Boolean))
      this.reject('a window state request')
  }

  /** Check the whole applied update before it can be joined with later commits. */
  validate(conn: WaylandConnection, events: readonly SurfaceCommitEvent[]): void {
    for (const event of events) {
      const surface = conn.surfaces.get(event.surfaceId)
      if (!surface || surface.incarnation !== event.surfaceIncarnation)
        this.reject('a stale surface')
      if (
        surface.role === SurfaceRole.Popup ||
        surface.role === SurfaceRole.Cursor ||
        surface.role === SurfaceRole.DragIcon
      )
        this.reject(surface.role)
      const error = this.#unsupported(event)
      if (error) this.reject(error)
      const { buffer } = event
      if (!buffer) continue
      const size = this.#sizes.get(surface)
      const { width, height } = buffer
      const { incarnation } = surface
      if (size?.incarnation !== incarnation) {
        this.#sizes.set(surface, { incarnation, width, height })
        continue
      }
      if (width !== size.width || height !== size.height) this.reject('a resized surface')
    }
  }

  #unsupported(event: SurfaceCommitEvent): string | null {
    if (event.webGpuBuffer) return 'a GPU buffer'
    if (event.popupGeometry) return 'popup geometry'
    if (event.bufferScale !== NORMAL_SCALE) return 'a scaled surface'
    if (event.bufferTransform !== WlOutputTransform.Normal) return 'a transformed surface'
    if (event.viewport) return 'a viewport'
    const { buffer } = event
    if (!buffer) return null
    if (buffer.format !== WlShmFormat.Xrgb8888) return 'a non-XRGB8888 buffer'
    if (buffer.width > MAX_DIMENSION || buffer.height > MAX_DIMENSION) return 'an oversized buffer'
    return null
  }

  /** A joined update or a refresh can outlive the role. Recheck its immutable snapshot. */
  canRead(conn: WaylandConnection, event: SurfaceCommitEvent): boolean {
    const error = this.#unsupported(event)
    if (!error) return true
    conn.failProtocol(this.#error(error))
    return false
  }

  read(updateId: number, events: readonly SurfaceCommitEvent[]): void {
    this.#probe(StationaryPhase.Read, updateId, events.map(identify), 0)
  }

  pixels(updateId: number, event: SurfaceCommitEvent, bytes: number): void {
    this.#probe(StationaryPhase.Pixels, updateId, [identify(event)], bytes)
  }

  pass(updateId: number, payloads: readonly SurfaceCommitPayload[]): void {
    this.#probe(
      StationaryPhase.Pass,
      updateId,
      payloads.map(identify),
      payloads.reduce(pixelBytes, 0),
    )
  }

  done(updateId: number): void {
    this.#probe(StationaryPhase.Done, updateId, [], 0)
  }

  #probe(
    phase: StationaryProbe['phase'],
    updateId: number,
    surfaces: StationaryProbe['surfaces'],
    bytes: number,
  ): void {
    this.#emit({ type: WorkerOutType.StationaryProbe, phase, updateId, surfaces, bytes })
  }
}
