import { describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WaylandServer,
  WlCompositorRequest,
  WlDisplayRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSurfaceRequest,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgToplevelEvent,
  XdgToplevelRequest,
  XdgToplevelState,
  XdgWmBaseRequest,
} from '../../../src/compositor'
import { NO_CONFIGURE, type ConfigureSerial } from '../../../src/wm'
import { MockWaylandClient } from './mock-client'

interface DecodedToplevelConfigure {
  readonly width: number
  readonly height: number
  readonly states: readonly number[]
  readonly serial: number
}

function decodeStatesArray(raw: unknown): number[] {
  const bytes = raw as Uint8Array
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: number[] = []
  for (let off = 0; off + 4 <= bytes.byteLength; off += 4) {
    out.push(view.getUint32(off, true))
  }
  return out
}

function extractConfigures(
  events: ReturnType<MockWaylandClient['drainEvents']>,
  toplevelId: number,
  xdgSurfaceId: number,
): DecodedToplevelConfigure[] {
  const out: DecodedToplevelConfigure[] = []
  let pending: { width: number; height: number; states: number[] } | null = null
  for (const ev of events) {
    if (ev.objectId === toplevelId && ev.opcode === XdgToplevelEvent.Configure) {
      pending = {
        width: ev.args[0] as number,
        height: ev.args[1] as number,
        states: decodeStatesArray(ev.args[2]),
      }
      continue
    }
    if (ev.objectId === xdgSurfaceId && ev.opcode === XdgSurfaceEvent.Configure && pending) {
      out.push({ ...pending, serial: ev.args[0] as number })
      pending = null
    }
  }
  return out
}

function setupToplevel(options: { readonly mapWithBuffer?: boolean } = {}) {
  /** Which of the window manager's configures each surface commit answered. */
  const answers: number[] = []
  const server = new WaylandServer({
    sink: {
      closeFd: () => {},
      onSurfaceCommitted: (events) => answers.push(...events.map((event) => event.answers)),
    },
  })
  const client = new MockWaylandClient()
  const conn = server.accept(client.transport)

  const send = (
    objectId: number,
    iface: string,
    opcode: number,
    args: Parameters<MockWaylandClient['req']>[3] = [],
  ) => {
    const msg = client.req(objectId, iface, opcode, args)
    conn.feed(msg.bytes, msg.fds)
    conn.dispatchBatch()
  }

  client.ifaceById.set(2, InterfaceName.WlRegistry)
  send(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2])
  conn.feed(client.bind(1, InterfaceName.WlCompositor, 6, 10).bytes)
  conn.feed(client.bind(3, InterfaceName.WlShm, 1, 11).bytes)
  conn.feed(client.bind(4, InterfaceName.XdgWmBase, 6, 12).bytes)
  conn.dispatchBatch()

  client.ifaceById.set(20, InterfaceName.WlSurface)
  client.ifaceById.set(21, InterfaceName.XdgSurface)
  client.ifaceById.set(22, InterfaceName.XdgToplevel)
  send(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [20])
  send(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [21, 20])
  send(21, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [22])
  client.drainEvents()

  // Initial bufferless commit -> emits initial 0x0 configure.
  send(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit)
  const initial = extractConfigures(client.drainEvents(), 22, 21)
  expect(initial).toHaveLength(1)
  expect(initial[0]).toMatchObject({ width: 0, height: 0, states: [] })

  const ack = (serial: number) => {
    send(21, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [serial])
  }

  const mapBuffer = () => {
    client.ifaceById.set(30, InterfaceName.WlShmPool)
    client.ifaceById.set(31, InterfaceName.WlBuffer)
    send(11, InterfaceName.WlShm, WlShmRequest.CreatePool, [30, 701, 16 * 16 * 4])
    send(30, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      31,
      0,
      16,
      16,
      16 * 4,
      WlShmFormat.Argb8888,
    ])
    send(20, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [31, 0, 0])
    send(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit)
    client.drainEvents()
  }

  if (options.mapWithBuffer) {
    ack(initial[0]!.serial)
    mapBuffer()
  }

  let wmSerial: number = NO_CONFIGURE
  /** The window manager asks for a size and states; its serials count from 1. */
  const request = (width: number, height: number, states: readonly number[], force: boolean) =>
    conn.requestToplevelConfigure(conn.getToplevel(22)!, {
      width,
      height,
      states,
      force,
      wmSerial: ++wmSerial as ConfigureSerial,
    })

  return {
    server,
    client,
    request,
    /** Commits the surface as it is and reports which configure that commit answered. */
    commit: () => {
      send(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit)
      return answers.at(-1)
    },
    conn,
    toplevel: () => conn.getToplevel(22)!,
    initialSerial: initial[0]!.serial,
    send,
    ack,
    drainConfigures: () => extractConfigures(client.drainEvents(), 22, 21),
  }
}

describe('Wayland toplevel configure coalescing', () => {
  test('coalesces rapid configure bursts while a serial is unacked and flushes only the final configure on ack_configure', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      const toplevel = h.toplevel()

      // First WM configure goes out immediately because no serial is pending.
      const firstSerial = h.request(
        400,
        300,
        [XdgToplevelState.Activated, XdgToplevelState.Resizing],
        false,
      )
      expect(firstSerial).not.toBeNull()
      expect(h.drainConfigures()).toEqual([
        {
          width: 400,
          height: 300,
          states: [XdgToplevelState.Activated, XdgToplevelState.Resizing],
          serial: firstSerial!,
        },
      ])

      // Burst of 25 resize configures while firstSerial is still unacked -> zero wire events!
      for (let i = 1; i <= 25; i++) {
        const result = h.request(
          400 + i * 10,
          300 + i * 6,
          [XdgToplevelState.Activated, XdgToplevelState.Resizing],
          false,
        )
        expect(result).toBeNull()
      }
      expect(h.drainConfigures()).toEqual([])
      expect(toplevel.xdgSurface.pendingConfigures).toHaveLength(1)

      // Acking firstSerial drains pendingConfigures and flushes ONLY the final geometry (650x450).
      h.ack(firstSerial!)
      const flushed = h.drainConfigures()
      expect(flushed).toHaveLength(1)
      expect(flushed[0]).toMatchObject({
        width: 650,
        height: 450,
        states: [XdgToplevelState.Activated, XdgToplevelState.Resizing],
      })
      expect(toplevel.xdgSurface.pendingConfigures).toHaveLength(1)

      // Acking the flushed serial drains pendingConfigures with no further configures queued.
      h.ack(flushed[0]!.serial)
      expect(h.drainConfigures()).toEqual([])
      expect(toplevel.xdgSurface.pendingConfigures).toHaveLength(0)
    } finally {
      h.server.dispose()
    }
  })

  test('preserves initial 0x0 configure and flushes coalesced WM configure after initial ack', () => {
    const h = setupToplevel()
    try {
      // WM configures before client acks initial 0x0 configure -> coalesced.
      expect(h.request(640, 480, [XdgToplevelState.Activated], false)).toBeNull()
      expect(h.request(700, 500, [XdgToplevelState.Activated], false)).toBeNull()
      expect(h.drainConfigures()).toEqual([])

      h.ack(h.initialSerial)
      const flushed = h.drainConfigures()
      expect(flushed).toHaveLength(1)
      expect(flushed[0]).toMatchObject({
        width: 700,
        height: 500,
        states: [XdgToplevelState.Activated],
      })
    } finally {
      h.server.dispose()
    }
  })

  test('preserves non-resize state transitions at identical dimensions', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      const s1 = h.request(
        500,
        400,
        [XdgToplevelState.Activated, XdgToplevelState.Resizing],
        false,
      )!
      h.drainConfigures()

      // Resizing ends at the exact same 500x400 size while s1 is unacked.
      expect(h.request(500, 400, [XdgToplevelState.Activated], false)).toBeNull()
      expect(h.drainConfigures()).toEqual([])

      h.ack(s1)
      const afterEndResize = h.drainConfigures()
      expect(afterEndResize).toHaveLength(1)
      expect(afterEndResize[0]).toMatchObject({
        width: 500,
        height: 400,
        states: [XdgToplevelState.Activated],
      })

      // Focus loss (Activated removed) at same dimensions while unacked also flushes cleanly.
      expect(h.request(500, 400, [], false)).toBeNull()
      h.ack(afterEndResize[0]!.serial)
      const afterBlur = h.drainConfigures()
      expect(afterBlur).toHaveLength(1)
      expect(afterBlur[0]).toMatchObject({ width: 500, height: 400, states: [] })
    } finally {
      h.server.dispose()
    }
  })

  test('skips redundant configure when coalesced target returns to last sent configure (A -> B -> A)', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      const toplevel = h.toplevel()
      const s1 = h.request(
        400,
        300,
        [XdgToplevelState.Activated, XdgToplevelState.Resizing],
        false,
      )!
      h.drainConfigures()

      // Resize A -> B -> A while s1 is unacked.
      expect(
        h.request(520, 380, [XdgToplevelState.Activated, XdgToplevelState.Resizing], false),
      ).toBeNull()
      expect(
        h.request(400, 300, [XdgToplevelState.Activated, XdgToplevelState.Resizing], false),
      ).toBeNull()

      h.ack(s1)
      expect(h.drainConfigures()).toEqual([])
      expect(toplevel.xdgSurface.pendingConfigures).toHaveLength(0)

      // The client has seen this very size, so its commits answer the last request.
      expect(h.commit()).toBe(3)

      // It may resize itself since, so the same size asked again is sent again.
      expect(
        h.request(400, 300, [XdgToplevelState.Activated, XdgToplevelState.Resizing], false),
      ).not.toBeNull()
      expect(h.drainConfigures()).toHaveLength(1)
    } finally {
      h.server.dispose()
    }
  })

  test('direct sendToplevelConfigure stays uncoalesced and waits until all pending serials are acked before flushing coalesced state', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      const toplevel = h.toplevel()
      const s1 = h.conn.sendToplevelConfigure(toplevel, 320, 240, [], NO_CONFIGURE)
      const s2 = h.conn.sendToplevelConfigure(toplevel, 360, 260, [], NO_CONFIGURE)
      expect(h.drainConfigures().map((c) => c.serial)).toEqual([s1, s2])

      // Queue coalesced WM configure while both s1 and s2 are unacked.
      expect(h.request(600, 400, [XdgToplevelState.Activated], false)).toBeNull()

      // Acking s1 leaves s2 still pending -> must NOT flush yet.
      h.ack(s1)
      expect(h.drainConfigures()).toEqual([])

      // Acking s2 empties pendingConfigures -> now flushes 600x400.
      h.ack(s2)
      const flushed = h.drainConfigures()
      expect(flushed).toHaveLength(1)
      expect(flushed[0]).toMatchObject({
        width: 600,
        height: 400,
        states: [XdgToplevelState.Activated],
      })
    } finally {
      h.server.dispose()
    }
  })

  test('destroy and unmap clear pending coalesced configures so stale configures never fire', () => {
    // 1. Toplevel destroy clears coalesced configure.
    const h1 = setupToplevel({ mapWithBuffer: true })
    try {
      const toplevel = h1.toplevel()
      const s1 = h1.request(400, 300, [XdgToplevelState.Activated], false)!
      h1.drainConfigures()
      h1.request(800, 600, [XdgToplevelState.Activated], false)
      expect(toplevel.coalescedConfigure).not.toBeNull()

      h1.send(22, InterfaceName.XdgToplevel, XdgToplevelRequest.Destroy)
      expect(toplevel.coalescedConfigure).toBeNull()
      h1.ack(s1)
      expect(h1.drainConfigures()).toEqual([])
    } finally {
      h1.server.dispose()
    }

    // 2. Unmap via explicit null buffer clears coalesced configure and does not replay on remap.
    const h2 = setupToplevel({ mapWithBuffer: true })
    try {
      const toplevel = h2.toplevel()
      h2.request(400, 300, [XdgToplevelState.Activated], false)
      h2.drainConfigures()
      h2.request(900, 700, [XdgToplevelState.Activated], false)
      expect(toplevel.coalescedConfigure).not.toBeNull()

      // Explicit null attach unmaps the toplevel.
      h2.send(20, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [0, 0, 0])
      h2.send(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit)
      expect(toplevel.coalescedConfigure).toBeNull()
      expect(toplevel.lastSentConfigure).toBeNull()

      // Stale WM configure while unmapped is ignored.
      expect(h2.request(950, 750, [XdgToplevelState.Activated], false)).toBeNull()
      expect(h2.drainConfigures()).toEqual([])

      // Remap via fresh bufferless commit -> sends clean 0x0 initial configure, acking does NOT replay 900x700.
      h2.send(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit)
      const remappedInitial = h2.drainConfigures()
      expect(remappedInitial).toHaveLength(1)
      expect(remappedInitial[0]).toMatchObject({ width: 0, height: 0, states: [] })

      h2.ack(remappedInitial[0]!.serial)
      expect(h2.drainConfigures()).toEqual([])
    } finally {
      h2.server.dispose()
    }
  })

  test('maximize, restore, and fullscreen transitions bypass coalescing even when an earlier ack flushes a queued focus configure first', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      const toplevel = h.toplevel()
      // Serial 2 is outstanding and a focus update is queued behind it.
      const serial2 = h.request(400, 400, [], false)!
      expect(serial2).not.toBeNull()
      h.drainConfigures()

      expect(h.request(400, 400, [XdgToplevelState.Activated], false)).toBeNull()
      expect(toplevel.coalescedConfigure).not.toBeNull()

      // Client sends set_maximized, unset_maximized, and ack_configure(serial2) BEFORE WM replies.
      h.send(22, InterfaceName.XdgToplevel, XdgToplevelRequest.SetMaximized)
      h.send(22, InterfaceName.XdgToplevel, XdgToplevelRequest.UnsetMaximized)
      h.ack(serial2)
      const flushedFocus = h.drainConfigures()
      expect(flushedFocus).toHaveLength(1)
      expect(flushedFocus[0]).toMatchObject({
        width: 400,
        height: 400,
        states: [XdgToplevelState.Activated],
      })

      // Queue an intermediate resize behind the flushed focus serial, then deliver both WM replies.
      expect(
        h.request(520, 460, [XdgToplevelState.Activated, XdgToplevelState.Resizing], false),
      ).toBeNull()
      expect(toplevel.coalescedConfigure).not.toBeNull()

      const maxSerial = h.request(
        1280,
        688,
        [XdgToplevelState.Activated, XdgToplevelState.Maximized],
        false,
      )
      expect(maxSerial).not.toBeNull()
      // Maximize supersedes the older queued resize.
      expect(toplevel.coalescedConfigure).toBeNull()

      const restoreSerial = h.request(400, 400, [XdgToplevelState.Activated], false)
      expect(restoreSerial).not.toBeNull()

      const emitted = h.drainConfigures()
      expect(emitted).toEqual([
        {
          width: 1280,
          height: 688,
          states: [XdgToplevelState.Activated, XdgToplevelState.Maximized],
          serial: maxSerial!,
        },
        {
          width: 400,
          height: 400,
          states: [XdgToplevelState.Activated],
          serial: restoreSerial!,
        },
      ])

      // Fullscreen toggle while an earlier serial is unacked also emits immediately.
      h.send(22, InterfaceName.XdgToplevel, XdgToplevelRequest.SetFullscreen, [0])
      const fsSerial = h.request(
        1280,
        720,
        [XdgToplevelState.Activated, XdgToplevelState.Fullscreen],
        false,
      )
      expect(fsSerial).not.toBeNull()
      const unfsSerial = h.request(400, 400, [XdgToplevelState.Activated], false)
      expect(unfsSerial).not.toBeNull()
      expect(h.drainConfigures()).toEqual([
        {
          width: 1280,
          height: 720,
          states: [XdgToplevelState.Activated, XdgToplevelState.Fullscreen],
          serial: fsSerial!,
        },
        {
          width: 400,
          height: 400,
          states: [XdgToplevelState.Activated],
          serial: unfsSerial!,
        },
      ])
    } finally {
      h.server.dispose()
    }
  })

  test('a commit reports the maximize it answers, sent past a request still unanswered', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      h.request(400, 300, [XdgToplevelState.Activated], false)
      const maximize = h.request(
        1280,
        680,
        [XdgToplevelState.Activated, XdgToplevelState.Maximized],
        true,
      )!
      h.ack(maximize)
      expect(h.commit()).toBe(2)
    } finally {
      h.server.dispose()
    }
  })

  test('a commit reports the request it answers, not the latest one', () => {
    const h = setupToplevel({ mapWithBuffer: true })
    try {
      expect(h.commit()).toBe(NO_CONFIGURE)
      const first = h.request(400, 300, [XdgToplevelState.Activated], false)!
      h.request(500, 350, [XdgToplevelState.Activated], false)
      h.request(600, 400, [XdgToplevelState.Activated], false)
      h.drainConfigures()

      // Sent or queued is not acknowledged.
      expect(h.commit()).toBe(NO_CONFIGURE)
      h.ack(first)
      expect(h.commit()).toBe(1)
      h.ack(h.drainConfigures()[0]!.serial)
      expect(h.commit()).toBe(3)
      expect(h.commit()).toBe(3)
    } finally {
      h.server.dispose()
    }
  })
})
