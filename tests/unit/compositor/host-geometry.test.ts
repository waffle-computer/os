import { describe, expect, test } from 'bun:test'
import {
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
} from '../../../src/compositor/worker-protocol'
import type { DisplayHostGpuBinding } from '../../../src/session/wayland'
import {
  DEFAULT_WINDOW_STATE,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  type ConfigureSerial,
  type WindowStateKeyValue,
} from '../../../src/wm'
import {
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
  makeSnapshot,
  mapToplevel,
  WINDOW_ID,
  type HostHarness,
} from './host-harness'

async function expectNoopCommit(h: HostHarness, payload: SurfaceCommitPayload): Promise<void> {
  h.runs.length = 0
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload })
  await h.flush()
  expect(h.runs).toEqual([])
}

function requestState(h: HostHarness, state: WindowStateKeyValue, value: boolean): void {
  h.deliver({
    type: WorkerOutType.ToplevelStateRequested,
    connectionGen: 1,
    toplevelId: 20,
    state,
    value,
  })
}

function configures(h: HostHarness) {
  return h.posted.filter((message) => message.type === WorkerInType.ConfigureToplevel)
}

function deliverShmCommitRange(
  h: ReturnType<typeof createHostHarness>,
  width: number,
  height: number,
  fromSeq: number,
  toSeq: number,
): void {
  for (let seq = fromSeq; seq <= toSeq; seq++) {
    h.deliver({
      type: WorkerOutType.SurfaceCommit,
      payload: makeShmCommit(width, height, { commitSeq: seq }),
    })
  }
}

function deliverGpuCommitRange(
  h: ReturnType<typeof createHostHarness>,
  makeGpuCommit: (width: number, height: number, ticket: number) => SurfaceCommitPayload,
  width: number,
  height: number,
  fromTicket: number,
  toTicket: number,
): void {
  for (let ticket = fromTicket; ticket <= toTicket; ticket++) {
    h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(width, height, ticket) })
  }
}

describe('CompositorHost geometry and toplevel deduplication', () => {
  installHostGlobals()

  test('same-size SHM commits and unchanged toplevel updates run no WM commands', async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      expect(h.runs).toEqual([[WmCommandKind.AddWindow]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 320, height: 240 })
      expect(h.mounts.has(WINDOW_ID)).toBe(true)
      h.runs.length = 0

      // 20 consecutive frames at 320x240 run no commands.
      deliverShmCommitRange(h, 320, 240, 2, 21)
      await h.flush()
      expect(h.display.presents).toBe(21)
      expect(h.runs).toEqual([])

      // Resizing to 480x360 commits the size once; repeated 480x360 commits do nothing.
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(480, 360, { commitSeq: 22 }),
      })
      await h.flush()
      expect(h.runs).toEqual([[WmCommandKind.CommitSize]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 480, height: 360 })
      await expectNoopCommit(h, makeShmCommit(480, 360, { commitSeq: 23 }))

      // An unchanged ToplevelUpdated runs nothing; a new title runs one UpdateWindow.
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: makeSnapshot() })
      expect(h.runs).toEqual([])
      const renamed = makeSnapshot({ title: 'demo-renamed' })
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.runs).toEqual([[WmCommandKind.UpdateWindow]])
      expect(h.engine.get(WINDOW_ID)?.title).toBe('demo-renamed')
      h.runs.length = 0
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.runs).toEqual([])

      // Unmap then remap with the same size re-adds the window and stays quiet afterwards.
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(0, 0, { commitSeq: 24, unmapped: true, pixels: null }),
      })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)).toBeUndefined()
      expect(h.mounts.has(WINDOW_ID)).toBe(false)

      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(480, 360, { commitSeq: 25 }),
      })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 480, height: 360 })
      await expectNoopCommit(h, makeShmCommit(480, 360, { commitSeq: 26 }))
    } finally {
      h.dispose()
    }
  })

  test('a same-size commit that answers a new configure is reported once', async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      const { wmSerial } = configures(h).at(-1)!.configure
      h.runs.length = 0
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(320, 240, { commitSeq: 2, answers: wmSerial }),
      })
      await h.flush()
      expect(h.runs).toEqual([[WmCommandKind.CommitSize]])
      h.posted.length = 0
      await expectNoopCommit(h, makeShmCommit(320, 240, { commitSeq: 3, answers: wmSerial }))
      expect(configures(h)).toEqual([])
    } finally {
      h.dispose()
    }
  })

  test('a size the client answers a configure with is the one it is asked for again', async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      const { wmSerial } = configures(h).at(-1)!.configure
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(500, 400, { commitSeq: 2, answers: wmSerial }),
      })
      await h.flush()
      const toggle = {
        kind: WmCommandKind.ToggleState,
        id: WINDOW_ID,
        state: WindowStateKey.Maximized,
      } as const
      h.engine.run([toggle])
      h.engine.run([toggle])
      expect(configures(h).at(-1)!.configure).toMatchObject({ width: 500, height: 400 })
    } finally {
      h.dispose()
    }
  })

  test('set_title after a user maximize keeps the window maximized', async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      h.engine.run([
        { kind: WmCommandKind.ToggleState, id: WINDOW_ID, state: WindowStateKey.Maximized },
      ])
      h.posted.length = 0

      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: makeSnapshot({ title: 'new' }) })
      expect(h.engine.get(WINDOW_ID)?.requested.maximized).toBe(true)
      expect(h.engine.get(WINDOW_ID)?.title).toBe('new')
      expect(configures(h)).toEqual([])
    } finally {
      h.dispose()
    }
  })

  test('a minimize requested before mapping is held without a forced reply', async () => {
    const h = createHostHarness()
    try {
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      requestState(h, WindowStateKey.Minimized, true)
      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.requested.minimized).toBe(true)
      expect(configures(h).map(({ configure }) => configure.force)).toEqual([false])
    } finally {
      h.dispose()
    }
  })

  test('client state requests are answered with forced configures, before and after mapping', async () => {
    const h = createHostHarness()
    try {
      h.deliver({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({
          requested: { ...DEFAULT_WINDOW_STATE, fullscreen: true },
          stateReply: true,
        }),
      })
      // Requested after registration but before the first buffer: held until mapping.
      requestState(h, WindowStateKey.Fullscreen, false)
      requestState(h, WindowStateKey.Maximized, true)
      expect(h.runs).toEqual([])
      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.requested).toEqual({
        maximized: true,
        fullscreen: false,
        minimized: false,
      })
      expect(configures(h)).toEqual([
        {
          type: WorkerInType.ConfigureToplevel,
          connectionGen: 1,
          toplevelId: 20,
          toplevelIncarnation: 1,
          configure: {
            width: 1280,
            height: 688,
            states: [WindowStateFlag.Activated, WindowStateFlag.Maximized],
            force: true,
            wmSerial: 1 as ConfigureSerial,
          },
        },
      ])

      // A redundant request after mapping still gets exactly one (forced) reply.
      h.posted.length = 0
      requestState(h, WindowStateKey.Maximized, true)
      expect(configures(h)).toHaveLength(1)
      expect(configures(h)[0]!.configure).toMatchObject({ width: 1280, height: 688, force: true })
    } finally {
      h.dispose()
    }
  })

  test('same-size WebGPU commits run no WM commands', async () => {
    const h = createHostHarness()
    const clientAbort = new AbortController()
    try {
      let gpuCommits = 0
      const binding: DisplayHostGpuBinding = {
        id: 1,
        resizeGeneration: 1,
        async commit() {
          gpuCommits++
        },
        async abandon() {},
        async dispose() {},
      }
      h.openGpuClient({
        pid: 42,
        generation: 1,
        signal: clientAbort.signal,
        async bind() {
          return binding
        },
      })
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      h.deliver({
        type: WorkerOutType.GpuBind,
        peer: { pid: 42, generation: 1 },
        connectionGen: 1,
        bindingKey: 7,
        resizeGeneration: 1,
        surfaceId: 10,
        surfaceIncarnation: 1,
      })
      await h.flush()

      const makeGpuCommit = (
        width: number,
        height: number,
        ticket: number,
      ): SurfaceCommitPayload => ({
        ...makeShmCommit(width, height, {
          commitSeq: ticket,
          pixels: null,
          gpu: {
            bindingKey: 7,
            resizeGeneration: 1,
            ticket,
            width,
            height,
            bufferId: 100 + ticket,
          },
        }),
      })

      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(640, 480, 1) })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 640, height: 480 })

      h.runs.length = 0
      deliverGpuCommitRange(h, makeGpuCommit, 640, 480, 2, 15)
      await h.flush()
      expect(gpuCommits).toBe(15)
      expect(h.runs).toEqual([])

      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(800, 600, 16) })
      await h.flush()
      expect(h.runs).toEqual([[WmCommandKind.CommitSize]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 800, height: 600 })
    } finally {
      clientAbort.abort()
      h.dispose()
    }
  })
})
