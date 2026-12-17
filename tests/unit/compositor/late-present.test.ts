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
  CLOSE_WINDOW,
  commit,
  commitTree,
  DISCONNECT,
  postedOf,
  refreshedSurfaces,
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
const OTHER_WINDOW_ID = `wl-1-${OTHER_TOPLEVEL}`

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
  expect(h.mounts.has(WINDOW_ID)).toBe(false)
}

describe('CompositorHost and a window that closed first', () => {
  const frames = installHostGlobals()

  for (const { name, close } of [
    { name: 'closing a window', close: (h: HostHarness) => h.deliver(CLOSE_WINDOW) },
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
          expect(h.display.visible.size).toBe(0)
          expect(h.errors).toEqual([])
        }))
    }
  }

  test('a late revision leaves a new window with the same id alone', () =>
    withWindow(async (h) => {
      await holdLatch(h)
      h.deliver(CLOSE_WINDOW)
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
      expect(h.engine.get(WINDOW_ID)).toBeDefined()
      expect(h.mounts.get(WINDOW_ID)?.children).toHaveLength(1)
    }))

  test("a closed window's subsurface has nowhere to draw, even once the id is taken again", () =>
    withWindow(async (h) => {
      // The root names its subsurface, which has not drawn yet.
      commitTree(h, 1, { child: { pixels: null } })
      await h.flush()
      const presents = h.display.presents
      h.deliver(CLOSE_WINDOW)
      h.deliver({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({ surfaceIncarnation: 2 }),
      })
      commit(h, { surfaceId: CHILD_SURFACE })
      await h.flush()
      expect(h.display.presents).toBe(presents)
      expect(h.host.surfaceCount).toBe(0)
    }))

  test('a tree whose window closes while the display opens is not drawn', () =>
    withSlowDisplay(async (h, open) => {
      commitTree(h)
      await h.flush()
      h.deliver(CLOSE_WINDOW)
      await open()
      expect(h.host.surfaceCount).toBe(0)
      expect(h.errors).toEqual([])
    }))

  test("a subsurface's own frame is not drawn when its window closes while the display opens", () =>
    withSlowDisplay(async (h, open) => {
      commit(h, { pixels: null, subsurfacesAbove: [CHILD_SNAPSHOT] })
      commit(h, { surfaceId: CHILD_SURFACE })
      await h.flush()
      h.deliver(CLOSE_WINDOW)
      await open()
      expect(h.host.surfaceCount).toBe(0)
      expect(h.errors).toEqual([])
    }))

  test('a late tree of a closed window does not take back a subsurface that moved away', () =>
    withSlowDisplay(async (h, open) => {
      h.deliver(OPEN_OTHER)
      commitTree(h, 1, { root: { pixels: null }, child: { pixels: null } })
      await h.flush()
      h.deliver(CLOSE_WINDOW)
      commit(h, { surfaceId: OTHER_ROOT, subsurfacesAbove: [CHILD_SNAPSHOT] })
      await open()
      commit(h, { surfaceId: CHILD_SURFACE })
      await h.flush()
      expect(h.mounts.get(OTHER_WINDOW_ID)?.children).toHaveLength(2)
    }))

  test('a revision that unmaps the window and draws its subsurface keeps it unmapped', () =>
    withWindow(async (h) => {
      commitTree(h)
      await h.flush()
      commitTree(h, 2, { root: UNMAPPED })
      await h.flush()
      expectNoWindow(h)
    }))

  test('closing the window a subsurface came from refreshes the window that took it over', () =>
    withWindow(async (h) => {
      commitTree(h)
      h.deliver(OPEN_OTHER)
      commit(h, { surfaceId: OTHER_ROOT })
      await h.flush()

      h.display.hold = true
      commitTree(h, 1, { group: 2, root: { surfaceId: OTHER_ROOT } })
      await h.flush()
      expect(h.display.inFlight).toBe(1)
      h.deliver(CLOSE_WINDOW)
      await h.flush()
      expect(h.display.inFlight).toBe(0)
      expect(refreshedSurfaces(h)).toEqual([OTHER_ROOT])
      expect(h.errors).toEqual([])
      expect(h.engine.get(OTHER_WINDOW_ID)).toBeDefined()
      frames.tick()
      expect(postedOf(h, WorkerInType.FrameTick)).toHaveLength(1)

      // The subsurface still belongs to the window that stayed, and mounts there.
      h.display.hold = false
      commit(h, { surfaceId: CHILD_SURFACE })
      await h.flush()
      expect(h.mounts.get(OTHER_WINDOW_ID)?.children).toHaveLength(2)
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
        commitTree(h, 1, {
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
