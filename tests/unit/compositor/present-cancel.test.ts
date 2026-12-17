import { describe, expect, test } from 'bun:test'
import { WaffleWebgpuSurfaceV1RevokeReason } from '../../../src/compositor/protocol/enums'
import {
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import {
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

const ROOT_SURFACE = 10
const CHILD_SURFACE = 11
const POPUP_SURFACE = 30
const POPUP_ID = 31

/** Display surfaces are numbered as the host mounts them: the window's root, then its subsurface. */
const ROOT_DISPLAY = 1
const CHILD_DISPLAY = 2

const CLOSE_WINDOW: WorkerOutMessage = {
  type: WorkerOutType.ToplevelUnmapped,
  connectionGen: 1,
  toplevelId: 20,
}
const CLOSE_POPUP: WorkerOutMessage = {
  type: WorkerOutType.PopupUnmapped,
  connectionGen: 1,
  popupId: POPUP_ID,
}
const DISCONNECT: WorkerOutMessage = {
  type: WorkerOutType.ClientDisconnected,
  connectionGen: 1,
}

function commit(h: HostHarness, patch: Partial<SurfaceCommitPayload> = {}): void {
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240, patch) })
}

const UNMAPPED = { unmapped: true, pixels: null } as const

const CHILD_SNAPSHOT = {
  surfaceId: CHILD_SURFACE,
  incarnation: 1,
  x: 0,
  y: 0,
  synchronized: true,
} as const

interface TreePatch {
  readonly root?: Partial<SurfaceCommitPayload>
  readonly child?: Partial<SurfaceCommitPayload>
}

/** The window's root, waiting on a frame callback, and one subsurface in a single revision. */
function commitTree(h: HostHarness, revision = 1, patch: TreePatch = {}): void {
  h.deliver({
    type: WorkerOutType.SurfaceTreeCommit,
    group: 1,
    revision,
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

function unmapSurface(h: HostHarness, surfaceId: number): void {
  commit(h, { surfaceId, ...UNMAPPED })
}

/** Runs against a mapped window and disposes the host afterwards. */
async function withWindow(run: (h: HostHarness) => Promise<void>): Promise<void> {
  const h = createHostHarness()
  try {
    await mapToplevel(h)
    await run(h)
  } finally {
    h.dispose()
  }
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

function postedOf(h: HostHarness, type: (typeof WorkerInType)[keyof typeof WorkerInType]) {
  return h.posted.filter((message) => message.type === type)
}

function refreshedSurfaces(h: HostHarness): number[] {
  return h.posted.flatMap((message) =>
    message.type === WorkerInType.SurfaceFullRefresh ? [message.surfaceId] : [],
  )
}

interface Teardown {
  readonly name: string
  readonly present: (h: HostHarness) => void
  readonly tearDown: (h: HostHarness) => void
}

const TEARDOWNS: readonly Teardown[] = [
  {
    name: 'closing a window',
    present: (h) => commit(h),
    tearDown: (h) => h.deliver(CLOSE_WINDOW),
  },
  {
    name: 'closing a window presenting a surface tree',
    present: (h) => commitTree(h),
    tearDown: (h) => h.deliver(CLOSE_WINDOW),
  },
  {
    name: 'closing a popup',
    present: commitPopup,
    tearDown: (h) => h.deliver(CLOSE_POPUP),
  },
  {
    name: 'a client disconnect',
    present: (h) => {
      commitTree(h)
      commitPopup(h)
    },
    tearDown: (h) => h.deliver(DISCONNECT),
  },
  {
    name: 'stopping the compositor',
    present: (h) => {
      commitTree(h)
      commitPopup(h)
    },
    tearDown: (h) => h.host.dispose(),
  },
]

describe('CompositorHost presents cut short by a teardown', () => {
  const frames = installHostGlobals()

  for (const { name, present, tearDown } of TEARDOWNS) {
    test(`${name} with a frame in flight reports no error`, async () => {
      const h = createHostHarness()
      try {
        await mapToplevel(h)
        h.display.hold = true
        present(h)
        await h.flush()
        expect(h.display.inFlight).toBeGreaterThan(0)

        tearDown(h)
        await h.flush()
        expect(h.display.inFlight).toBe(0)
        expect(h.errors).toEqual([])
        expect(refreshedSurfaces(h)).toEqual([])
      } finally {
        h.dispose()
      }
    })
  }

  test("closing a window cancels its desynchronized subsurface's frame silently", () =>
    withWindow(async (h) => {
      await holdChildFrame(h)
      h.deliver(CLOSE_WINDOW)
      await h.flush()
      expect(h.display.inFlight).toBe(0)
      expect(h.errors).toEqual([])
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

      h.deliver(CLOSE_WINDOW)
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
    test(`frame callbacks run after a close cancels a tree ${when}`, async () => {
      const h = createHostHarness()
      try {
        await mapToplevel(h)
        h.display.hold = true
        commitTree(h)
        if (inFlight) await h.flush()
        expect(h.display.inFlight).toBe(inFlight ? 1 : 0)
        expect(frames.pending).toBe(0)

        h.deliver(CLOSE_WINDOW)
        await h.flush()
        expect(h.display.inFlight).toBe(0)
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

  test("closing a popup hides nothing about its window's own failure", async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      h.display.hold = true
      commit(h)
      commitPopup(h)
      await h.flush()
      h.deliver(CLOSE_POPUP)
      h.display.fail(new Error('Display service retired'))
      await h.flush()
      expect(h.errors).toEqual(['Display service retired'])
    } finally {
      h.dispose()
    }
  })
})
