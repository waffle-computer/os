import { describe, expect, test } from 'bun:test'
import { WaffleWebgpuSurfaceV1RevokeReason } from '../../../src/compositor/protocol/enums'
import { WorkerInType, WorkerOutType } from '../../../src/compositor/worker-protocol'
import {
  CHILD_DISPLAY,
  CHILD_SURFACE,
  closeWindow,
  commit,
  commitTree,
  DISCONNECT,
  postedOf,
  refreshedSurfaces,
  retire,
  ROOT_DISPLAY,
  ROOT_SURFACE,
  surfacesOnPage,
  UNMAPPED,
  unmapSurface,
  withWindow,
} from './host-commits'
import {
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

const POPUP_SURFACE = 30
const POPUP_ID = 31

function closePopup(h: HostHarness): void {
  h.deliver({ type: WorkerOutType.PopupUnmapped, connectionGen: 1, popupId: POPUP_ID })
  retire(h, POPUP_SURFACE)
}

function commitPopup(h: HostHarness): void {
  h.deliver({
    type: WorkerOutType.PopupRegistered,
    snapshot: {
      connectionGen: 1,
      surfaceId: POPUP_SURFACE,
      surfaceIncarnation: 1,
      popupId: POPUP_ID,
      parentSurfaceId: ROOT_SURFACE,
      geometry: { x: 0, y: 0, width: 64, height: 64 },
      grabbed: false,
    },
  })
  commit(h, { surfaceId: POPUP_SURFACE })
}

/** Mounts the subsurface, then leaves one present of its own in flight. */
async function holdChildFrame(h: HostHarness): Promise<void> {
  commitTree(h)
  await h.flush()
  h.display.hold = true
  commit(h, { surfaceId: CHILD_SURFACE })
  await h.flush()
  expect(h.display.inFlight).toBe(1)
}

interface Teardown {
  readonly name: string
  readonly present: (h: HostHarness) => void
  readonly tearDown: (h: HostHarness) => void
  /** Whether the frame in flight is cancelled, or finishes before its canvas goes. */
  readonly cancels: boolean
}

const TEARDOWNS: readonly Teardown[] = [
  {
    name: 'closing a window',
    present: (h) => commit(h),
    tearDown: closeWindow,
    cancels: false,
  },
  {
    name: 'closing a window presenting a surface tree',
    present: (h) => commitTree(h),
    tearDown: closeWindow,
    cancels: false,
  },
  {
    name: 'closing a popup',
    present: commitPopup,
    tearDown: closePopup,
    cancels: false,
  },
  {
    name: 'a client disconnect',
    present: (h) => {
      commitTree(h)
      commitPopup(h)
    },
    tearDown: (h) => h.deliver(DISCONNECT),
    cancels: true,
  },
  {
    name: 'stopping the compositor',
    present: (h) => {
      commitTree(h)
      commitPopup(h)
    },
    tearDown: (h) => h.host.dispose(),
    cancels: true,
  },
]

describe('CompositorHost presents cut short by a teardown', () => {
  const frames = installHostGlobals()

  for (const { name, present, tearDown, cancels } of TEARDOWNS) {
    test(`${name} with a frame in flight reports no error`, async () => {
      const h = createHostHarness()
      try {
        await mapToplevel(h)
        h.display.hold = true
        present(h)
        await h.flush()
        const inFlight = h.display.inFlight
        expect(inFlight).toBeGreaterThan(0)
        const presented = h.host.surfaceCount

        tearDown(h)
        await h.flush()
        expect(h.display.inFlight).toBe(cancels ? 0 : inFlight)
        h.display.settle()
        await h.flush()
        expect(h.host.surfaceCount).toBe(cancels ? 0 : presented - 1)
        expect(h.errors).toEqual([])
        expect(refreshedSurfaces(h)).toEqual([])
      } finally {
        h.dispose()
      }
    })
  }

  test("closing a window keeps its desynchronized subsurface's frame for the next window", () =>
    withWindow(async (h) => {
      await holdChildFrame(h)
      closeWindow(h)
      await h.flush()
      h.display.settle()
      await h.flush()
      expect(h.display.visible.has(CHILD_DISPLAY)).toBe(true)
      expect(surfacesOnPage(h)).toEqual([])
      expect(h.errors).toEqual([])
      expect(refreshedSurfaces(h)).toEqual([])
    }))

  test('closing a window with a WebGPU frame in flight only revokes its binding', async () => {
    const h = createHostHarness()
    const client = new AbortController()
    const publication = Promise.withResolvers<void>()
    const binding = { connectionGen: 1, bindingKey: 7, resizeGeneration: 1 }
    try {
      h.openGpuClient({
        pid: 42,
        generation: 1,
        signal: client.signal,
        bind: async () => ({
          id: 1,
          resizeGeneration: 1,
          commit: () => publication.promise,
          abandon: async () => {},
          dispose: async () => publication.reject(new Error('Surface disposed')),
        }),
      })
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      h.deliver({
        type: WorkerOutType.GpuBind,
        peer: { pid: 42, generation: 1 },
        surfaceId: ROOT_SURFACE,
        surfaceIncarnation: 1,
        ...binding,
      })
      await h.flush()
      const gpu = { ...binding, ticket: 1, width: 320, height: 240, bufferId: 101 }
      commit(h, { pixels: null, gpu })
      await h.flush()

      closeWindow(h)
      await h.flush()
      expect(h.errors).toEqual([])
      expect(postedOf(h, WorkerInType.GpuPublished)).toEqual([])
      expect(postedOf(h, WorkerInType.GpuRevoked)).toEqual([
        expect.objectContaining({
          ...binding,
          reason: WaffleWebgpuSurfaceV1RevokeReason.SurfaceLost,
        }),
      ])
    } finally {
      client.abort()
      h.dispose()
    }
  })

  for (const inFlight of [true, false]) {
    const when = inFlight ? 'in flight' : 'still queued'
    test(`a window that closes with a tree ${when} still gets its frame callbacks`, async () => {
      const h = createHostHarness()
      try {
        await mapToplevel(h)
        h.display.hold = true
        commitTree(h)
        if (inFlight) await h.flush()
        expect(h.display.inFlight).toBe(inFlight ? 1 : 0)
        expect(frames.pending).toBe(0)

        closeWindow(h)
        await h.flush()
        h.display.settle()
        await h.flush()
        expect(surfacesOnPage(h)).toEqual([])
        frames.tick()
        expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(1)
      } finally {
        h.dispose()
      }
    })
  }

  test('unmapping a subsurface mid-revision still shows the window its new frame', () =>
    withWindow(async (h) => {
      commitTree(h)
      await h.flush()
      frames.tick()
      h.display.hold = true
      const pixels = new ArrayBuffer(320 * 240 * 4)
      commitTree(h, 2, { root: { pixels } })
      await h.flush()
      expect(h.display.inFlight).toBe(1)

      unmapSurface(h, CHILD_SURFACE)
      await h.flush()
      h.display.settle()
      await h.flush()
      expect(h.display.visible.get(ROOT_DISPLAY)?.pixels === pixels).toBe(true)
      expect(h.display.visible.has(CHILD_DISPLAY)).toBe(false)
      expect(h.errors).toEqual([])
      expect(refreshedSurfaces(h)).toEqual([])
      frames.tick()
      expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(2)
      expect(h.engine.get(WINDOW_ID)).toBeDefined()
    }))

  test('a revision that fails while its subsurface waits to unmap is reported', () =>
    withWindow(async (h) => {
      h.display.hold = true
      commitTree(h)
      await h.flush()
      unmapSurface(h, CHILD_SURFACE)
      await h.flush()
      h.display.fail(new Error('Pixel memory limit'))
      await h.flush()
      expect(h.errors).toEqual(['Pixel memory limit'])
    }))

  test("a subsurface's own failed frame is reported when the next revision unmaps it", () =>
    withWindow(async (h) => {
      await holdChildFrame(h)
      commitTree(h, 2, { root: { pixels: null }, child: UNMAPPED })
      await h.flush()
      h.display.fail(new Error('Pixel memory limit'))
      await h.flush()
      expect(h.errors).toEqual(['Pixel memory limit'])
      expect(h.display.visible.has(CHILD_DISPLAY)).toBe(false)
    }))

  test('a subsurface stays unmapped when an earlier frame of its own was still queued', () =>
    withWindow(async (h) => {
      await holdChildFrame(h)
      commit(h, { surfaceId: CHILD_SURFACE })
      commitTree(h, 2, { child: UNMAPPED })
      await h.flush()
      h.display.hold = false
      h.display.settle()
      await h.flush()
      expect(h.display.visible.has(ROOT_DISPLAY)).toBe(true)
      expect(h.display.visible.has(CHILD_DISPLAY)).toBe(false)
    }))

  for (const [name, present] of [
    ['a surface', (h: HostHarness) => commit(h)],
    ['a surface tree', (h: HostHarness) => commitTree(h)],
  ] as const) {
    test(`a failed present of ${name} is reported, whatever its message says`, async () => {
      const h = createHostHarness()
      try {
        await mapToplevel(h)
        h.display.hold = true
        present(h)
        await h.flush()
        h.display.fail(new Error('Surface disposed'))
        await h.flush()
        expect(h.errors).toEqual(['Surface disposed'])
      } finally {
        h.dispose()
      }
    })
  }

  test("a client's disconnect hides nothing about another client's failure", async () => {
    const h = createHostHarness()
    const other = { connectionGen: 2, surfaceId: 50 }
    try {
      await mapToplevel(h)
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration(other) })
      h.display.hold = true
      commit(h)
      commit(h, other)
      await h.flush()
      h.deliver(DISCONNECT)
      h.display.fail(new Error('Display service retired'))
      await h.flush()
      expect(h.errors).toEqual(['Display service retired'])
    } finally {
      h.dispose()
    }
  })
})
