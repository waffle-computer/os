import { describe, expect, test } from 'bun:test'
import { NO_LINK } from '../../../src/compositor/ports'
import {
  CompositorWorkerSession,
  InterfaceName,
  WlCompositorRequest,
  WaylandServer,
  WlDataDeviceManagerRequest,
  WlDataDeviceRequest,
  WlDataOfferRequest,
  WlDataSourceEvent,
  WlDataSourceRequest,
  WlKeyboardEvent,
  WlKeyboardKeymapFormat,
  WlPointerRequest,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSurfaceRequest,
  WorkerInType,
  WorkerOutType,
  ZwpTextInputManagerV3Request,
  ZwpTextInputV3Event,
  ZwpTextInputV3Request,
  type WorkerOutMessage,
} from '../../../src/compositor'
import { NO_MODIFIERS } from '../../../src/compositor/seat-output'
import { xkbKeymapBytes } from '../../../src/compositor/xkb-keymap'
import { KeyboardLayout } from '../../../src/wm'
import {
  bindWaylandGlobal,
  concatWaylandBytes,
  decodeWaylandEvents,
  encodeWaylandReq,
  RecordingTransport,
} from '../../wayland-helpers'

/** The client's first surface, as the session knows it. */
const FIRST_SURFACE = { connectionGen: 1, surfaceId: 7, surfaceIncarnation: 1 }

function createWorkerHarness(options: {
  readonly readChunks: Uint8Array[]
  readonly onReadRects?: (id: number, port: MessagePort) => void
}) {
  const listenerChan = new MessageChannel()
  const readRectsChan = new MessageChannel()
  const emitted: WorkerOutMessage[] = []
  const session = new CompositorWorkerSession((msg) => emitted.push(msg))
  const pipeWrites: Uint8Array[] = []
  const released: string[] = []
  const sentPayloads: { client: number; data: Uint8Array; handles?: readonly string[] }[] = []
  let nextReceive: ((reply: Record<string, unknown>) => void) | null = null
  let waitForReceive: (() => void) | null = null
  const chunks = options.readChunks.slice()

  listenerChan.port1.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
    const req = event.data
    const id = req.id as number
    if (req.op === 'receive') {
      nextReceive = (reply) => listenerChan.port1.postMessage({ op: 'reply', id, ...reply })
      const wake = waitForReceive
      waitForReceive = null
      wake?.()
      return
    }
    if (req.op === 'send') {
      const data = req.data as Uint8Array
      sentPayloads.push({
        client: req.client as number,
        data,
        handles: req.handles as readonly string[] | undefined,
      })
      listenerChan.port1.postMessage({ op: 'reply', id, errno: 0, count: data.byteLength })
      return
    }
    if (req.op === 'createPipe') {
      listenerChan.port1.postMessage({
        op: 'reply',
        id,
        errno: 0,
        pipe: { read: 'pipe-r-1', write: 'pipe-w-1' },
      })
      return
    }
    if (req.op === 'readPipe') {
      const next = chunks.shift() ?? new Uint8Array(0)
      const maxBytes = req.maxBytes as number
      listenerChan.port1.postMessage({
        op: 'reply',
        id,
        errno: 0,
        data: next.subarray(0, Math.min(maxBytes, next.byteLength)),
      })
      return
    }
    if (req.op === 'writePipe') {
      const chunk = req.data as Uint8Array
      pipeWrites.push(chunk.slice())
      listenerChan.port1.postMessage({ op: 'reply', id, errno: 0, count: chunk.byteLength })
      return
    }
    if (req.op === 'retainReadFileHandle') {
      listenerChan.port1.postMessage({ op: 'reply', id, errno: 0, file: 9 })
      return
    }
    if (req.op === 'release') {
      released.push(req.handle as string)
      listenerChan.port1.postMessage({ op: 'reply', id, errno: 0 })
      return
    }
    listenerChan.port1.postMessage({ op: 'reply', id, errno: 0 })
  }
  listenerChan.port1.start()

  readRectsChan.port1.onmessage = (event: MessageEvent<{ id: number }>) => {
    if (options.onReadRects) {
      options.onReadRects(event.data.id, readRectsChan.port1)
      return
    }
    const buf = new Uint8Array(4 * 4 * 4)
    buf.fill(0xff)
    readRectsChan.port1.postMessage(
      { type: 'readRectsReply', id: event.data.id, ok: true, buffer: buf.buffer },
      [buf.buffer],
    )
  }
  readRectsChan.port1.start()

  session.handleMessage({
    type: WorkerInType.Init,
    listenerPort: listenerChan.port2,
    readRectsPort: readRectsChan.port2,
    output: {
      width: 800,
      height: 600,
      refreshMilliHz: 60_000,
      scale: 1,
      name: 'TEST',
      description: 'Test',
    },
  })
  listenerChan.port1.postMessage({
    op: 'accepted',
    client: 1,
    credentials: { pid: 10, uid: 1000, gid: 1000 },
  })

  const awaitReceive = () =>
    nextReceive
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waitForReceive = resolve
        })

  const feed = async (
    reqs: Uint8Array[],
    handles?: { id: string; readable: boolean; pipe: boolean }[],
  ) => {
    await awaitReceive()
    const deliver = nextReceive!
    nextReceive = null
    deliver({ errno: 0, data: concatWaylandBytes(reqs), handles })
    await awaitReceive()
  }

  const bindBaseClient = () =>
    feed([
      encodeWaylandReq(1, InterfaceName.WlDisplay, 1, [2]),
      bindWaylandGlobal(1, InterfaceName.WlCompositor, 6, 3),
      bindWaylandGlobal(3, InterfaceName.WlShm, 1, 4),
      bindWaylandGlobal(6, InterfaceName.WlSeat, 7, 5),
      bindWaylandGlobal(7, InterfaceName.WlDataDeviceManager, 3, 6),
      encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [7]),
      encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [8]),
      encodeWaylandReq(5, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [9]),
      encodeWaylandReq(
        6,
        InterfaceName.WlDataDeviceManager,
        WlDataDeviceManagerRequest.GetDataDevice,
        [10, 5],
      ),
    ])

  const waitUntil = async (predicate: () => boolean) => {
    for (let i = 0; i < 100 && !predicate(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
  }

  const publishTextSelection = (serial: number) =>
    feed([
      encodeWaylandReq(
        6,
        InterfaceName.WlDataDeviceManager,
        WlDataDeviceManagerRequest.CreateDataSource,
        [11],
      ),
      encodeWaylandReq(11, InterfaceName.WlDataSource, WlDataSourceRequest.Offer, [
        'text/plain;charset=utf-8',
      ]),
      encodeWaylandReq(10, InterfaceName.WlDataDevice, WlDataDeviceRequest.SetSelection, [
        11,
        serial,
      ]),
    ])

  const commitCursorAndSet = (size: number, serial: number, hx: number, hy: number, fdId: string) =>
    feed(
      [
        encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [12, 0, size * size * 4]),
        encodeWaylandReq(12, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
          13,
          0,
          size,
          size,
          size * 4,
          WlShmFormat.Argb8888,
        ]),
        encodeWaylandReq(8, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [13, 0, 0]),
        encodeWaylandReq(8, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
        encodeWaylandReq(9, InterfaceName.WlPointer, WlPointerRequest.SetCursor, [
          serial,
          8,
          hx,
          hy,
        ]),
      ],
      [{ id: fdId, readable: true, pipe: false }],
    )

  const dispose = () => {
    session.dispose()
    listenerChan.port1.close()
    readRectsChan.port1.close()
  }

  return {
    session,
    emitted,
    pipeWrites,
    released,
    sentPayloads,
    feed,
    bindBaseClient,
    publishTextSelection,
    commitCursorAndSet,
    waitUntil,
    dispose,
  }
}

function waitMicrotasks(turns = 6): Promise<void> {
  let p = Promise.resolve()
  for (let i = 0; i < turns; i++) p = p.then(() => undefined)
  return p
}

describe('Slice 4 Wayland protocol extensions & host pipe bridging', () => {
  test('wl_seat.get_keyboard sends XKB v1 keymap FD and repeat_info, and keymap is NUL-terminated', () => {
    const keymapBytes = xkbKeymapBytes(new KeyboardLayout())
    expect(keymapBytes[keymapBytes.byteLength - 1]).toBe(0)

    const closedFds: number[] = []
    const server = new WaylandServer({
      sink: { closeFd: (fd) => closedFds.push(fd) },
    })
    server.setKeymap({ fdHandle: 42, size: keymapBytes.byteLength })
    const transport = new RecordingTransport()
    const conn = server.accept(transport)

    conn.feed(encodeWaylandReq(1, InterfaceName.WlDisplay, 1, [2]))
    conn.feed(bindWaylandGlobal(6, InterfaceName.WlSeat, 7, 3))
    conn.feed(encodeWaylandReq(3, InterfaceName.WlSeat, WlSeatRequest.GetKeyboard, [4]))
    server.dispatchTurn()

    const fds = transport.drainFds()
    const events = decodeWaylandEvents(
      transport.drainBytes(),
      {
        1: InterfaceName.WlDisplay,
        2: InterfaceName.WlRegistry,
        3: InterfaceName.WlSeat,
        4: InterfaceName.WlKeyboard,
      },
      fds,
    )
    const keymapEv = events.find((e) => e.objectId === 4 && e.opcode === WlKeyboardEvent.Keymap)
    const repeatEv = events.find((e) => e.objectId === 4 && e.opcode === WlKeyboardEvent.RepeatInfo)
    expect(keymapEv).toBeDefined()
    expect(keymapEv!.args[0]).toBe(WlKeyboardKeymapFormat.XkbV1)
    expect(keymapEv!.args[2]).toBe(keymapBytes.byteLength)
    expect(fds).toContain(42)
    expect(repeatEv).toBeDefined()
    expect(repeatEv!.args).toEqual([25, 400])
    server.dispose()
  })

  test('zwp_text_input_v3 handles enable/cursor/commit and delivers UTF-8 preedit and commit with done serial', () => {
    const tiStates: { enabled: boolean; x: number; y: number }[] = []
    const server = new WaylandServer({
      sink: {
        closeFd: () => {},
        onTextInputStateChanged: (ev) =>
          tiStates.push({ enabled: ev.enabled, x: ev.cursorRect.x, y: ev.cursorRect.y }),
      },
    })
    const transport = new RecordingTransport()
    const conn = server.accept(transport)

    conn.feed(encodeWaylandReq(1, InterfaceName.WlDisplay, 1, [2]))
    conn.feed(bindWaylandGlobal(1, InterfaceName.WlCompositor, 6, 3))
    conn.feed(bindWaylandGlobal(6, InterfaceName.WlSeat, 7, 4))
    conn.feed(bindWaylandGlobal(11, InterfaceName.ZwpTextInputManagerV3, 1, 5))
    conn.feed(encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [6]))
    conn.feed(
      encodeWaylandReq(
        5,
        InterfaceName.ZwpTextInputManagerV3,
        ZwpTextInputManagerV3Request.GetTextInput,
        [7, 4],
      ),
    )
    server.dispatchTurn()
    transport.drainBytes()

    conn.sendKeyboardEnter(6, [])
    conn.feed(encodeWaylandReq(7, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Enable, []))
    conn.feed(
      encodeWaylandReq(
        7,
        InterfaceName.ZwpTextInputV3,
        ZwpTextInputV3Request.SetCursorRectangle,
        [12, 24, 2, 18],
      ),
    )
    conn.feed(encodeWaylandReq(7, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Commit, []))
    server.dispatchTurn()

    expect(tiStates).toEqual([{ enabled: true, x: 12, y: 24 }])

    conn.sendTextInputCommit({
      preeditText: '日本',
      preeditBeginByte: 6,
      preeditEndByte: 6,
      commitText: null,
      deleteBeforeBytes: 0,
      deleteAfterBytes: 0,
    })
    conn.sendTextInputCommit({
      preeditText: null,
      preeditBeginByte: 0,
      preeditEndByte: 0,
      commitText: '日本',
      deleteBeforeBytes: 0,
      deleteAfterBytes: 0,
    })

    const events = decodeWaylandEvents(transport.drainBytes(), {
      7: InterfaceName.ZwpTextInputV3,
    })
    const tiEvents = events.filter((e) => e.objectId === 7)
    expect(tiEvents.map((e) => e.opcode)).toEqual([
      ZwpTextInputV3Event.Enter,
      ZwpTextInputV3Event.PreeditString,
      ZwpTextInputV3Event.Done,
      ZwpTextInputV3Event.CommitString,
      ZwpTextInputV3Event.Done,
    ])
    expect(tiEvents[1]!.args).toEqual(['日本', 6, 6])
    expect(tiEvents[2]!.args).toEqual([1])
    expect(tiEvents[3]!.args).toEqual(['日本'])
    expect(tiEvents[4]!.args).toEqual([1])
    server.dispose()
  })

  test('cross-client selection forwards recipient pipe FD directly to owner wl_data_source.send', () => {
    const closedFds: number[] = []
    const server = new WaylandServer({ sink: { closeFd: (fd) => closedFds.push(fd) } })

    const tA = new RecordingTransport()
    const cA = server.accept(tA)
    const tB = new RecordingTransport()
    const cB = server.accept(tB)

    for (const c of [cA, cB]) {
      c.feed(encodeWaylandReq(1, InterfaceName.WlDisplay, 1, [2]))
      c.feed(bindWaylandGlobal(6, InterfaceName.WlSeat, 7, 3))
      c.feed(bindWaylandGlobal(7, InterfaceName.WlDataDeviceManager, 3, 4))
      c.feed(
        encodeWaylandReq(
          4,
          InterfaceName.WlDataDeviceManager,
          WlDataDeviceManagerRequest.GetDataDevice,
          [5, 3],
        ),
      )
      c.feed(bindWaylandGlobal(1, InterfaceName.WlCompositor, 6, 8))
      c.feed(
        encodeWaylandReq(8, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [10]),
      )
    }
    server.dispatchTurn()
    tA.drainBytes()
    tB.drainBytes()

    const serialA = cA.sendKeyboardEnter(10, [])!
    server.notifyKeyboardFocus(cA.connectionGen)
    cA.feed(
      encodeWaylandReq(
        4,
        InterfaceName.WlDataDeviceManager,
        WlDataDeviceManagerRequest.CreateDataSource,
        [6],
      ),
    )
    cA.feed(
      encodeWaylandReq(6, InterfaceName.WlDataSource, WlDataSourceRequest.Offer, ['text/plain']),
    )
    cA.feed(
      encodeWaylandReq(5, InterfaceName.WlDataDevice, WlDataDeviceRequest.SetSelection, [
        6,
        serialA,
      ]),
    )
    server.dispatchTurn()
    tA.drainBytes()

    cB.sendKeyboardEnter(10, [])
    server.notifyKeyboardFocus(cB.connectionGen)
    const eventsB = decodeWaylandEvents(tB.drainBytes(), {
      5: InterfaceName.WlDataDevice,
      0xff000000: InterfaceName.WlDataOffer,
    })
    const offerEvent = eventsB.find((e) => e.objectId === 5 && e.opcode === 0)
    expect(offerEvent).toBeDefined()
    const offerId = offerEvent!.args[0] as number

    cB.feed(
      encodeWaylandReq(offerId, InterfaceName.WlDataOffer, WlDataOfferRequest.Receive, [
        'text/plain',
        0,
      ]),
      [77],
    )
    server.dispatchTurn()

    const fdsA = tA.drainFds()
    const eventsA = decodeWaylandEvents(
      tA.drainBytes(),
      {
        6: InterfaceName.WlDataSource,
      },
      fdsA,
    )
    const sendEvent = eventsA.find((e) => e.objectId === 6 && e.opcode === WlDataSourceEvent.Send)
    expect(sendEvent).toBeDefined()
    expect(sendEvent!.args[0]).toBe('text/plain')
    expect(fdsA).toEqual([77])
    expect(closedFds).toContain(77)

    server.setHostSelection(['text/plain'])
    const cancelEvents = decodeWaylandEvents(tA.drainBytes(), { 6: InterfaceName.WlDataSource })
    expect(cancelEvents.some((e) => e.opcode === WlDataSourceEvent.Cancelled)).toBe(true)
    server.dispose()
  })

  test('forwardDataSourceSend waits for async transport send before closing transferred FD', async () => {
    const closedFds: number[] = []
    const sendGate = Promise.withResolvers<void>()
    let sentWithFd = false
    const server = new WaylandServer({ sink: { closeFd: (fd) => closedFds.push(fd) } })
    const conn = server.accept({
      send(_bytes, fds) {
        if (fds?.includes(99)) {
          sentWithFd = true
          return sendGate.promise
        }
        return undefined
      },
      close() {},
    })

    conn.feed(encodeWaylandReq(1, InterfaceName.WlDisplay, 1, [2]))
    conn.feed(bindWaylandGlobal(6, InterfaceName.WlSeat, 7, 3))
    conn.feed(bindWaylandGlobal(7, InterfaceName.WlDataDeviceManager, 3, 4))
    conn.feed(
      encodeWaylandReq(
        4,
        InterfaceName.WlDataDeviceManager,
        WlDataDeviceManagerRequest.CreateDataSource,
        [6],
      ),
    )
    server.dispatchTurn()

    const source = conn.objects.get(6)!.data as Parameters<typeof conn.forwardDataSourceSend>[0]
    conn.forwardDataSourceSend(source, 'text/plain', 99)
    expect(sentWithFd).toBe(true)
    expect(closedFds).not.toContain(99)

    sendGate.resolve()
    await waitMicrotasks(4)
    expect(closedFds).toContain(99)
    server.dispose()
  })

  test('CompositorWorkerSession bridges host clipboard pipes and reads cursor surface pixels', async () => {
    const h = createWorkerHarness({
      readChunks: [new TextEncoder().encode('from-guest'), new Uint8Array(0)],
    })
    await h.bindBaseClient()

    h.session.handleMessage({
      type: WorkerInType.KeyboardEnter,
      ...FIRST_SURFACE,
      keys: [],
      modifiers: NO_MODIFIERS,
      focusGen: 1,
    })
    h.session.handleMessage({ type: WorkerInType.SetHostSelection, text: 'hello-from-host' })
    await waitMicrotasks(8)

    await h.feed(
      [
        encodeWaylandReq(0xff000000, InterfaceName.WlDataOffer, WlDataOfferRequest.Receive, [
          'text/plain;charset=utf-8',
          0,
        ]),
      ],
      [{ id: 'guest-pipe-w', readable: false, pipe: true }],
    )
    await h.waitUntil(() => h.released.includes('guest-pipe-w'))
    expect(new TextDecoder().decode(h.pipeWrites[0])).toBe('hello-from-host')
    expect(h.released).toContain('guest-pipe-w')

    h.sentPayloads.length = 0
    await h.publishTextSelection(1)
    h.session.handleMessage({
      type: WorkerInType.ReadSelection,
      requestId: 55,
      mimeType: 'text/plain;charset=utf-8',
    })
    await h.waitUntil(() =>
      h.emitted.some((m) => m.type === WorkerOutType.SelectionReadResult && m.requestId === 55),
    )
    const readRes = h.emitted.find(
      (m) => m.type === WorkerOutType.SelectionReadResult && m.requestId === 55,
    )
    expect(readRes).toEqual({
      type: WorkerOutType.SelectionReadResult,
      requestId: 55,
      ok: true,
      text: 'from-guest',
    })
    // Socket sends go out one at a time, so the fake pipe can be read to its end before this one.
    const writeEndSent = () => h.sentPayloads.some((p) => p.handles?.includes('pipe-w-1'))
    await h.waitUntil(writeEndSent)
    expect(writeEndSent()).toBe(true)
    await h.waitUntil(() => h.released.includes('pipe-r-1'))
    expect(h.released).toContain('pipe-r-1')

    h.session.handleMessage({
      type: WorkerInType.PointerEnter,
      ...FIRST_SURFACE,
      newestLink: NO_LINK,
      rootIncarnation: FIRST_SURFACE.surfaceIncarnation,
      x: 10,
      y: 10,
    })
    await h.commitCursorAndSet(4, 2, 3, 5, 'cursor-shm-fd')
    await h.waitUntil(() => h.emitted.some((m) => m.type === WorkerOutType.CursorUpdated))

    const cursorMsg = h.emitted.find((m) => m.type === WorkerOutType.CursorUpdated)
    expect(cursorMsg).toBeDefined()
    if (cursorMsg && cursorMsg.type === WorkerOutType.CursorUpdated) {
      expect(cursorMsg.cursor.hidden).toBe(false)
      expect(cursorMsg.cursor.hotspotX).toBe(3)
      expect(cursorMsg.cursor.hotspotY).toBe(5)
      expect(cursorMsg.cursor.width).toBe(4)
      expect(cursorMsg.cursor.height).toBe(4)
      expect(cursorMsg.cursor.pixels?.byteLength).toBe(64)
    }
    h.dispose()
  })

  test('oversized cursor (>128px) is rejected before readRects and selection >1 MiB reports error', async () => {
    const bigChunk = new Uint8Array(65_536)
    bigChunk.fill(65)
    let readRectsCalls = 0
    const h = createWorkerHarness({
      readChunks: Array.from({ length: 17 }, () => bigChunk),
      onReadRects: () => {
        readRectsCalls++
      },
    })
    await h.bindBaseClient()

    h.session.handleMessage({
      type: WorkerInType.PointerEnter,
      ...FIRST_SURFACE,
      newestLink: NO_LINK,
      rootIncarnation: FIRST_SURFACE.surfaceIncarnation,
      x: 5,
      y: 5,
    })
    await h.commitCursorAndSet(256, 1, 2, 2, 'huge-cursor-fd')
    await h.waitUntil(() => h.emitted.some((m) => m.type === WorkerOutType.CursorUpdated))
    const cursorEv = h.emitted.find((m) => m.type === WorkerOutType.CursorUpdated)
    expect(cursorEv).toBeDefined()
    if (cursorEv && cursorEv.type === WorkerOutType.CursorUpdated) {
      expect(cursorEv.cursor.pixels).toBeNull()
    }
    expect(readRectsCalls).toBe(0)

    await h.publishTextSelection(1)
    h.session.handleMessage({
      type: WorkerInType.ReadSelection,
      requestId: 88,
      mimeType: 'text/plain;charset=utf-8',
    })
    await h.waitUntil(() =>
      h.emitted.some((m) => m.type === WorkerOutType.SelectionReadResult && m.requestId === 88),
    )
    const tooBig = h.emitted.find(
      (m) => m.type === WorkerOutType.SelectionReadResult && m.requestId === 88,
    )
    expect(tooBig).toEqual({
      type: WorkerOutType.SelectionReadResult,
      requestId: 88,
      ok: false,
      error: 'Selection exceeds 1 MiB clipboard limit',
    })
    h.dispose()
  })
})
