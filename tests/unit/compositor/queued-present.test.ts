import { describe, expect, test } from 'bun:test'
import { WorkerOutType, type SurfaceCommitPayload } from '../../../src/compositor/worker-protocol'
import {
  CHILD_DISPLAY,
  CHILD_SURFACE,
  CLOSE_WINDOW,
  commit,
  commitTree,
  ROOT_SURFACE,
  unmapSurface,
  withWindow,
} from './host-commits'
import {
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

const NESTED_SURFACE = 12
const POPUP_SURFACE = 30
const OTHER_ROOT = 40
const OTHER_TOPLEVEL = 41

/** A parent's commit that places one subsurface at (40, 30). */
function placing(surfaceId: number): Partial<SurfaceCommitPayload> {
  return {
    subsurfacesAbove: [{ surfaceId, incarnation: 1, x: 40, y: 30, synchronized: true }],
  }
}

/** Puts a frame of the surface in flight, so that its next commits wait for a turn. */
async function holdFrame(h: HostHarness, patch: Partial<SurfaceCommitPayload> = {}) {
  h.display.hold = true
  commit(h, patch)
  await h.flush()
  expect(h.display.inFlight).toBe(1)
}

/** Settles presents, and the ones that waited for them, until none is left. */
async function drain(h: HostHarness): Promise<void> {
  while (h.display.inFlight > 0) {
    h.display.settle()
    await h.flush()
  }
}

function canvasOf(h: HostHarness, windowId: string, surfaceId: number): HTMLElement | undefined {
  const children = Array.from(h.mounts.get(windowId)?.children ?? []) as HTMLElement[]
  return children.find((child) => child.dataset.surface === String(surfaceId))
}

describe('CompositorHost commits that wait behind a held frame', () => {
  installHostGlobals()

  test('a subsurface hidden and shown again while its first tree waits keeps its place', () =>
    withWindow(async (h) => {
      await holdFrame(h)
      commitTree(h, 1, { root: placing(CHILD_SURFACE) })
      unmapSurface(h, CHILD_SURFACE)
      const pixels = new ArrayBuffer(320 * 240 * 4)
      commit(h, { surfaceId: CHILD_SURFACE, pixels })
      await drain(h)
      expect(canvasOf(h, WINDOW_ID, CHILD_SURFACE)?.style).toMatchObject({
        left: '40px',
        top: '30px',
        zIndex: '1',
      })
      expect(h.display.visible.get(CHILD_DISPLAY)?.pixels === pixels).toBe(true)
      expect(h.errors).toEqual([])
    }))

  for (const { name, surfaceId, open } of [
    {
      name: 'popup',
      surfaceId: POPUP_SURFACE,
      open: (h: HostHarness) =>
        h.deliver({
          type: WorkerOutType.PopupRegistered,
          snapshot: {
            connectionGen: 1,
            surfaceId: POPUP_SURFACE,
            surfaceIncarnation: 1,
            popupId: 31,
            parentSurfaceId: ROOT_SURFACE,
            geometry: { x: 0, y: 0, width: 64, height: 64 },
            grabbed: false,
          },
        }),
    },
    { name: 'subsurface', surfaceId: CHILD_SURFACE, open: (h: HostHarness) => commitTree(h) },
  ]) {
    test(`a ${name} shows the frame after a tree of its own`, () =>
      withWindow(async (h) => {
        open(h)
        await h.flush()
        const own = { surfaceId, ...placing(NESTED_SURFACE) }
        await holdFrame(h, own)
        h.deliver({
          type: WorkerOutType.SurfaceTreeCommit,
          group: 3,
          revision: 1,
          updates: [makeShmCommit(62, 62, own), makeShmCommit(8, 8, { surfaceId: NESTED_SURFACE })],
        })
        const pixels = new ArrayBuffer(320 * 240 * 4)
        commit(h, { ...own, pixels })
        await drain(h)
        expect(h.display.visible.get(CHILD_DISPLAY)?.pixels === pixels).toBe(true)
        expect(h.errors).toEqual([])
      }))
  }

  test('a subsurface that moved away draws on after its old window closes mid-tree', () =>
    withWindow(async (h) => {
      h.deliver({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ surfaceId: OTHER_ROOT, toplevelId: OTHER_TOPLEVEL }),
      })
      commit(h, { surfaceId: OTHER_ROOT })
      commitTree(h)
      await h.flush()

      await holdFrame(h)
      commitTree(h, 2)
      commit(h, { surfaceId: OTHER_ROOT, ...placing(CHILD_SURFACE) })
      await h.flush()
      commit(h, { surfaceId: CHILD_SURFACE })
      h.deliver(CLOSE_WINDOW)
      await drain(h)
      expect(canvasOf(h, `wl-1-${OTHER_TOPLEVEL}`, CHILD_SURFACE)).toBeDefined()
      expect(h.errors).toEqual([])
    }))
})
