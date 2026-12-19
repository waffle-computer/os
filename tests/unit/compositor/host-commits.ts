import {
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import {
  commitOf,
  createHostHarness,
  makeShmCommit,
  mapToplevel,
  nextCommitId,
  type HostHarness,
} from './host-harness'

export const ROOT_SURFACE = 10
export const CHILD_SURFACE = 11

/** Display surfaces are numbered as the host mounts them: the window's root, then its subsurface. */
export const ROOT_DISPLAY = 1
export const CHILD_DISPLAY = 2

/** The last message about a surface, which the worker sends once nothing names it any more. */
export function retire(h: HostHarness, surfaceId: number): void {
  h.deliver({
    type: WorkerOutType.SurfaceRetired,
    connectionGen: 1,
    surfaceId,
    surfaceIncarnation: 1,
  })
}

export function closeWindow(h: HostHarness): void {
  h.deliver({ type: WorkerOutType.ToplevelUnmapped, connectionGen: 1, toplevelId: 20 })
  retire(h, ROOT_SURFACE)
}

/** The surfaces whose canvases are in a window or popup. */
export function surfacesOnPage(h: HostHarness): number[] {
  const canvases = Array.from(h.display.canvases.values())
  return canvases
    .filter((canvas) => canvas.parentElement !== null)
    .map((canvas) => Number(canvas.dataset.surface))
}

export const DISCONNECT: WorkerOutMessage = {
  type: WorkerOutType.ClientDisconnected,
  connectionGen: 1,
}

export const UNMAPPED = { unmapped: true, pixels: null } as const

export const CHILD_SNAPSHOT = {
  surfaceId: CHILD_SURFACE,
  incarnation: 1,
  x: 0,
  y: 0,
  link: 1,
} as const

export function commit(h: HostHarness, patch: Partial<SurfaceCommitPayload> = {}): void {
  h.deliver(commitOf(makeShmCommit(320, 240, patch)))
}

interface TreePatch {
  readonly group?: number
  readonly root?: Partial<SurfaceCommitPayload>
  readonly child?: Partial<SurfaceCommitPayload>
}

/** The window's root, waiting on a frame callback, and one subsurface in a single revision. */
export function commitTree(h: HostHarness, patch: TreePatch = {}): void {
  h.deliver({
    type: WorkerOutType.SurfaceTreeCommit,
    commitId: nextCommitId(),
    group: patch.group ?? 1,
    updates: [
      makeShmCommit(320, 240, {
        subsurfacesAbove: [CHILD_SNAPSHOT],
        hasFrameCallbacks: true,
        ...patch.root,
      }),
      makeShmCommit(64, 64, { surfaceId: CHILD_SURFACE, ...patch.child }),
    ],
  })
}

export function unmapSurface(h: HostHarness, surfaceId: number): void {
  commit(h, { surfaceId, ...UNMAPPED })
}

/** Runs against a mapped window and disposes the host afterwards. */
export async function withWindow(run: (h: HostHarness) => Promise<void>): Promise<void> {
  const h = createHostHarness()
  try {
    await mapToplevel(h)
    await run(h)
  } finally {
    h.dispose()
  }
}

export function postedOf(h: HostHarness, type: (typeof WorkerInType)[keyof typeof WorkerInType]) {
  return h.posted.filter((message) => message.type === type)
}

export function refreshedSurfaces(h: HostHarness): number[] {
  return h.posted.flatMap((message) =>
    message.type === WorkerInType.SurfaceFullRefresh ? [message.surfaceId] : [],
  )
}
