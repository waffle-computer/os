import { describe, expect, test } from 'bun:test'
import type { DisplayHost } from '../../../src/session/wayland'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import { FakeDisplay } from './fake-display'
import {
  CHILD_SNAPSHOT,
  CHILD_SURFACE,
  closeWindow,
  commit,
  commitTree,
  DISCONNECT,
  postedOf,
  refreshedSurfaces,
  ROOT_SURFACE,
  surfacesOnPage,
  UNMAPPED,
  withWindow,
} from './host-commits'
import {
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

const OTHER_ROOT = 40
const OTHER_TOPLEVEL = 41
/** The window manager's name for the second window that opens, also after the first has closed. */
const SECOND_WINDOW_ID = 'wl-2'

/** A second window of the same client. */
const OPEN_OTHER: WorkerOutMessage = {
  type: WorkerOutType.ToplevelRegistered,
  registration: makeRegistration({ surfaceId: OTHER_ROOT, toplevelId: OTHER_TOPLEVEL }),
}

/** Leaves a revision of the window latching: shown, with the display's answer on its way. */
async function holdLatch(h: HostHarness): Promise<void> {
  h.display.hold = true
  commitTree(h)
  await h.flush()
  expect(h.display.inFlight).toBe(1)
  h.display.latch()
}

/** Runs against a window that has not drawn yet and disposes the host afterwards. */
async function withNewWindow(run: (h: HostHarness) => Promise<void>): Promise<void> {
  const h = createHostHarness()
  try {
    h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
    await run(h)
  } finally {
    h.dispose()
  }
}

/** Runs against a window whose display opens once `open` is called. */
async function withSlowDisplay(
  run: (h: HostHarness, open: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const display = new FakeDisplay()
  const opening = Promise.withResolvers<DisplayHost>()
  const h = createHostHarness({ openDisplay: () => opening.promise })
  try {
    h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
    await run(h, () => {
      opening.resolve(display)
      return h.flush()
    })
  } finally {
    h.dispose()
  }
}

function expectNoWindow(h: HostHarness): void {
  expect(h.engine.get(WINDOW_ID)).toBeUndefined()
  expect(h.engine.get(SECOND_WINDOW_ID)).toBeUndefined()
  expect(h.mounts.size).toBe(0)
}

describe('CompositorHost and a window that closed first', () => {
  const frames = installHostGlobals()

  for (const { name, close } of [
    { name: 'closing a window', close: closeWindow },
    { name: 'a client disconnect', close: (h: HostHarness) => h.deliver(DISCONNECT) },
    { name: 'stopping the compositor', close: (h: HostHarness) => h.host.dispose() },
  ]) {
    for (const { when, withOne } of [
      { when: 'first', withOne: withNewWindow },
      { when: 'next', withOne: withWindow },
    ]) {
      test(`${name} while its ${when} revision latches leaves it closed`, () =>
        withOne(async (h) => {
          await holdLatch(h)
          close(h)
          await h.flush()
          expect(h.display.inFlight).toBe(1)
          expectNoWindow(h)

          h.display.settle()
          await h.flush()
          expectNoWindow(h)
          expect(surfacesOnPage(h)).toEqual([])
          expect(h.errors).toEqual([])
        }))
    }
  }

  test('a late revision leaves a new window with the same objects alone', () =>
    withWindow(async (h) => {
      await holdLatch(h)
      closeWindow(h)
      h.deliver({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ surfaceIncarnation: 2 }),
      })
      h.display.settle()
      await h.flush()
      expectNoWindow(h)

      h.display.hold = false
      commit(h, { surfaceIncarnation: 2 })
      await h.flush()
      expect(h.engine.get(SECOND_WINDOW_ID)).toBeDefined()
      expect(h.mounts.get(SECOND_WINDOW_ID)?.children).toHaveLength(1)
    }))

  test("a closed window's subsurface shows in the next window only once that places it", () =>
    withWindow(async (h) => {
      // The root names its subsurface, which has not drawn yet.
      commitTree(h, { child: { pixels: null } })
      await h.flush()
      closeWindow(h)
      h.deliver({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ surfaceIncarnation: 2 }),
      })
      commit(h, { surfaceId: CHILD_SURFACE })
      commit(h, { surfaceIncarnation: 2 })
      await h.flush()
      expect(surfacesOnPage(h)).toEqual([ROOT_SURFACE])
      commit(h, { surfaceIncarnation: 2, pixels: null, subsurfacesAbove: [CHILD_SNAPSHOT] })
      await h.flush()
      expect(surfacesOnPage(h)).toEqual([CHILD_SURFACE, ROOT_SURFACE])
    }))

  test('a tree whose window closes while the display opens only keeps its subsurface', () =>
    withSlowDisplay(async (h, open) => {
      commitTree(h)
      await h.flush()
      closeWindow(h)
      await open()
      expect(h.host.surfaceCount).toBe(1)
      expect(surfacesOnPage(h)).toEqual([])
      expect(h.errors).toEqual([])
    }))

  test("a subsurface's own frame is not shown when its window closes while the display opens", () =>
    withSlowDisplay(async (h, open) => {
      commit(h, { pixels: null, subsurfacesAbove: [CHILD_SNAPSHOT] })
      commit(h, { surfaceId: CHILD_SURFACE })
      await h.flush()
      closeWindow(h)
      await open()
      expect(surfacesOnPage(h)).toEqual([])
      expect(h.errors).toEqual([])
    }))

  test('a late tree of a closed window does not take back a subsurface that moved away', () =>
    withSlowDisplay(async (h, open) => {
      h.deliver(OPEN_OTHER)
      commitTree(h, { root: { pixels: null }, child: { pixels: null } })
      await h.flush()
      closeWindow(h)
      commit(h, { surfaceId: OTHER_ROOT, subsurfacesAbove: [CHILD_SNAPSHOT] })
      await open()
      commit(h, { surfaceId: CHILD_SURFACE })
      await h.flush()
      expect(h.mounts.get(SECOND_WINDOW_ID)?.children).toHaveLength(2)
    }))

  test('a revision that unmaps the window and draws its subsurface keeps it unmapped', () =>
    withWindow(async (h) => {
      commitTree(h)
      await h.flush()
      commitTree(h, { root: UNMAPPED })
      await h.flush()
      expectNoWindow(h)
    }))

  test('closing the window a subsurface came from leaves it in the window that took it over', () =>
    withWindow(async (h) => {
      commitTree(h)
      h.deliver(OPEN_OTHER)
      commit(h, { surfaceId: OTHER_ROOT })
      await h.flush()

      h.display.hold = true
      const moved = { ...CHILD_SNAPSHOT, link: CHILD_SNAPSHOT.link + 1 }
      commitTree(h, { group: 2, root: { surfaceId: OTHER_ROOT, subsurfacesAbove: [moved] } })
      await h.flush()
      expect(h.display.inFlight).toBe(1)
      closeWindow(h)
      await h.flush()
      expect(h.display.inFlight).toBe(1)
      h.display.settle()
      await h.flush()
      expect(h.mounts.get(SECOND_WINDOW_ID)?.children).toHaveLength(2)
      expect(refreshedSurfaces(h)).toEqual([])
      expect(h.errors).toEqual([])
      frames.tick()
      expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(1)
    }))
})

/** The display's answer to a partial frame whose base it no longer holds. */
function fullRefreshError(): Error {
  return Object.assign(new Error('Full frame upload required'), { code: 'full-refresh-required' })
}

describe('CompositorHost presents that fail', () => {
  const frames = installHostGlobals()

  const PRESENTS = [
    {
      name: 'a surface',
      present: (h: HostHarness) => commit(h, { hasFrameCallbacks: true }),
      surfaces: [10],
    },
    { name: 'a surface tree', present: (h: HostHarness) => commitTree(h), surfaces: [10, 11] },
  ] as const

  for (const { name, present, surfaces } of PRESENTS) {
    for (const { failure, reported } of [
      { failure: new Error('Display pixel memory limit'), reported: true },
      { failure: fullRefreshError(), reported: false },
    ]) {
      test(`${name} failing with "${failure.message}" still answers its frame callbacks`, () =>
        withWindow(async (h) => {
          h.display.hold = true
          present(h)
          await h.flush()
          h.display.fail(failure)
          await h.flush()
          frames.tick()
          expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(1)
          expect(refreshedSurfaces(h)).toEqual([...surfaces])
          expect(h.errors).toEqual(reported ? [failure.message] : [])
        }))
    }
  }

  for (const { name, present } of [
    {
      name: 'an unmap',
      present: (h: HostHarness) => commit(h, { ...UNMAPPED, hasFrameCallbacks: true }),
    },
    {
      name: 'a surface with no window',
      present: (h: HostHarness) => commit(h, { surfaceId: 99, hasFrameCallbacks: true }),
    },
    {
      name: 'a tree where only the subsurface asks',
      present: (h: HostHarness) =>
        commitTree(h, {
          root: { hasFrameCallbacks: false },
          child: { hasFrameCallbacks: true },
        }),
    },
  ]) {
    test(`${name} answers its frame callbacks`, () =>
      withWindow(async (h) => {
        present(h)
        await h.flush()
        frames.tick()
        expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(1)
      }))
  }

  test('a tree answers its frame callbacks when the display never opens', async () => {
    const h = createHostHarness({
      openDisplay: () => Promise.reject(new Error('Display unavailable')),
    })
    try {
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      commitTree(h)
      await h.flush()
      frames.tick()
      expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(1)
    } finally {
      h.dispose()
    }
  })
})
