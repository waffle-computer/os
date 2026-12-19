import wabt from 'wabt'
import {
  InterfaceName as I,
  WlBufferRequest,
  WlPointerButtonState,
  WlPointerEvent,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSurfaceRequest,
  WpViewporterRequest,
  WpViewportRequest,
  XdgSurfaceRequest,
  XdgToplevelRequest,
} from '../../src/compositor'
import {
  bindWaylandGlobal,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../wayland-helpers'
import { markedPixels, selectBuffer, STRIDE } from './marked-shm'
import { buildWaylandUnixAddr, toWatHex } from './wayland-client'

/** The content size the client opens at when the compositor leaves the size to it. */
export const RESIZABLE_CLIENT_SIZE = { width: 320, height: 240 } as const
export const RESIZABLE_CLIENT_TITLE = 'waffle-resizable'

/** Surface the client draws around its window, as toolkits do for drop shadows. */
export interface ShadowMargins {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

const NO_SHADOW: ShadowMargins = { left: 0, top: 0, right: 0, bottom: 0 }

const SEAT_GLOBAL = 6
const VIEWPORTER_GLOBAL = 8
const BUFFER_PX = 64
const BUFFER_ID = 21
const WASM_PAGE = 65536

const Guest = {
  Setup: 0x0200,
  Pool: 0x0600,
  Frame: 0x0700,
  Pixels: 0x4000,
} as const

/** Request arguments start 8 bytes into a message. */
const ARGUMENTS = 8
const ACK_BYTES = 12

/**
 * A Wayland client that takes every size it is configured to, like a toolkit window: each
 * `xdg_surface.configure` is acknowledged and answered with one frame of that size. A 64x64
 * buffer is scaled to it through `wp_viewport`, so no size needs a new buffer. It exits on
 * `xdg_toplevel.close`. Marked frames use 1:1 pixels so their last rows and columns can be counted.
 *
 * At the optional reflow width the client chooses its own height, as if text has wrapped.
 * A press resizes the window so that its bottom right corner is where the pointer was, which
 * makes both the size and the pointer position the client's own. With a `shadow`, each frame is
 * that much larger than the window and sets the window geometry to leave it out.
 */
export async function buildWaylandResizableGuestWasm(
  shadow?: ShadowMargins,
  options: {
    readonly marked?: boolean
    readonly minHeight?: number
    readonly reflow?: { readonly width: number; readonly height: number }
  } = {},
): Promise<Uint8Array> {
  const margins = shadow ?? NO_SHADOW
  const marginX = margins.left + margins.right
  const marginY = margins.top + margins.bottom
  const address = buildWaylandUnixAddr()
  const beforeCommit = [
    bindWaylandGlobal(VIEWPORTER_GLOBAL, I.WpViewporter, 1, 6),
    encodeWaylandReq(6, I.WpViewporter, WpViewporterRequest.GetViewport, [7, 10]),
    bindWaylandGlobal(SEAT_GLOBAL, I.WlSeat, 7, 13),
    encodeWaylandReq(13, I.WlSeat, WlSeatRequest.GetPointer, [14]),
  ]
  if (options.minHeight !== undefined) {
    beforeCommit.push(
      encodeWaylandReq(12, I.XdgToplevel, XdgToplevelRequest.SetMinSize, [0, options.minHeight]),
    )
  }
  const setup = buildToplevelSetupBatch(RESIZABLE_CLIENT_TITLE, beforeCommit)
  const { marked, reflow } = options
  const side = marked ? STRIDE : BUFFER_PX
  // A cropped buffer may start partway through a row. Reserve the full final stride.
  const poolBytes = side * (marked ? side + 1 : side) * 4
  const pages = Math.ceil((Guest.Pixels + poolBytes) / WASM_PAGE)
  const create = encodeWaylandReq(20, I.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    BUFFER_ID,
    0,
    side,
    side,
    side * 4,
    WlShmFormat.Xrgb8888,
  ])
  const destroy = encodeWaylandReq(BUFFER_ID, I.WlBuffer, WlBufferRequest.Destroy)
  const pool = concatWaylandBytes([
    encodeWaylandReq(4, I.WlShm, WlShmRequest.CreatePool, [20, 0, poolBytes]),
    create.subarray(0, marked ? 0 : create.byteLength),
  ])
  const { width, height } = RESIZABLE_CLIENT_SIZE
  const geometry = encodeWaylandReq(11, I.XdgSurface, XdgSurfaceRequest.SetWindowGeometry, [
    margins.left,
    margins.top,
    width,
    height,
  ])
  const geometryBytes = shadow ? geometry.byteLength : 0
  const frame = concatWaylandBytes([
    encodeWaylandReq(11, I.XdgSurface, XdgSurfaceRequest.AckConfigure, [0]),
    geometry.subarray(0, geometryBytes),
    encodeWaylandReq(7, I.WpViewport, WpViewportRequest.SetDestination, [
      width + marginX,
      height + marginY,
    ]),
    create.subarray(0, marked ? create.byteLength : 0),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.Attach, [BUFFER_ID, 0, 0]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, side, side]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.Commit),
    destroy.subarray(0, marked ? destroy.byteLength : 0),
  ])

  const unacked = Guest.Frame + ACK_BYTES
  const geometrySize = unacked + ARGUMENTS + 8
  const surfaceSize = unacked + geometryBytes + ARGUMENTS
  const reflowHeight = reflow
    ? `(if (i32.eq (local.get $width) (i32.const ${reflow.width}))
      (then (local.set $height (i32.const ${reflow.height}))))`
    : ''
  const setGeometrySize = shadow
    ? `(i32.store (i32.const ${geometrySize}) (local.get $width))
    (i32.store (i32.const ${geometrySize + 4}) (local.get $height))`
    : ''

  const createArgs = surfaceSize + 8 + ARGUMENTS
  const attachArgs = createArgs + create.byteLength
  const release = Guest.Frame + frame.byteLength - destroy.byteLength
  const select = marked ? selectBuffer(surfaceSize, createArgs, attachArgs, release, BUFFER_ID) : ''
  const selectFrame = marked ? '(call $selectBuffer)' : ''
  const wat = `
(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "memfd_create" (func $memfd_create (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))

  (memory (export "memory") ${pages})
  (data (i32.const 0x0000) "${toWatHex(address)}")
  (data (i32.const 0x0080) "wlshm")
  (data (i32.const ${Guest.Setup}) "${toWatHex(setup)}")
  (data (i32.const ${Guest.Pool}) "${toWatHex(pool)}")
  (data (i32.const ${Guest.Frame}) "${toWatHex(frame)}")

  ;; Scratch: 0x0100 socket, 0x0104 memfd, 0x0108 length out, 0x010c flags out, 0x0110 fd count out,
  ;; 0x0120 iovec, 0x1000..0x2fff received events.
  (global $sock (mut i32) (i32.const 0))
  ;; Where the pointer is on the surface, as 24.8 fixed-point numbers.
  (global $x (mut i32) (i32.const 0))
  (global $y (mut i32) (i32.const 0))

  (func $check (param $failed i32) (param $code i32)
    (if (local.get $failed) (then (call $proc_exit (local.get $code)))))

  (func $send (param $ptr i32) (param $len i32) (param $fd_count i32)
    (local $sent i32)
    (loop $more
      (call $check
        (call $sendmsg (global.get $sock)
          (i32.add (local.get $ptr) (local.get $sent))
          (i32.sub (local.get $len) (local.get $sent))
          (i32.const 0) (i32.const 0) (i32.const 0)
          (i32.const 0x0104) (local.get $fd_count) (i32.const 0x0108))
        (i32.const 10))
      (local.set $fd_count (i32.const 0))
      (local.set $sent (i32.add (local.get $sent) (i32.load (i32.const 0x0108))))
      (br_if $more (i32.lt_u (local.get $sent) (local.get $len)))))

  ${marked ? markedPixels(margins) : ''}
  ${select}
  (func $paint
    (local $at i32)
    (loop $pixel
      (i32.store (i32.add (i32.const ${Guest.Pixels}) (local.get $at)) ${marked ? '(call $color (local.get $at))' : '(i32.const 0xff10d040)'})
      (local.set $at (i32.add (local.get $at) (i32.const 4)))
      (br_if $pixel (i32.lt_u (local.get $at) (i32.const ${poolBytes}))))
    (i32.store (i32.const 0x0120) (i32.const ${Guest.Pixels}))
    (i32.store (i32.const 0x0124) (i32.const ${poolBytes}))
    (call $check
      (call $fd_pwrite (i32.load (i32.const 0x0104)) (i32.const 0x0120) (i32.const 1) (i64.const 0) (i32.const 0x0108))
      (i32.const 11)))

  ;; Every later frame shows a window of this size.
  (func $resize (param $width i32) (param $height i32)
    ${reflowHeight}
    ${setGeometrySize}
    (i32.store (i32.const ${surfaceSize}) (i32.add (local.get $width) (i32.const ${marginX})))
    (i32.store (i32.const ${surfaceSize + 4}) (i32.add (local.get $height) (i32.const ${marginY}))))

  (func $pointer (param $at i32) (param $opcode i32)
    (if (i32.eq (local.get $opcode) (i32.const ${WlPointerEvent.Enter}))
      (then
        (global.set $x (i32.load offset=16 (local.get $at)))
        (global.set $y (i32.load offset=20 (local.get $at)))))
    (if (i32.eq (local.get $opcode) (i32.const ${WlPointerEvent.Motion}))
      (then
        (global.set $x (i32.load offset=12 (local.get $at)))
        (global.set $y (i32.load offset=16 (local.get $at)))))
    (if (i32.ne (local.get $opcode) (i32.const ${WlPointerEvent.Button})) (then (return)))
    (if (i32.ne (i32.load offset=20 (local.get $at)) (i32.const ${WlPointerButtonState.Pressed}))
      (then (return)))
    (call $resize
      (i32.sub (i32.shr_s (global.get $x) (i32.const 8)) (i32.const ${margins.left}))
      (i32.sub (i32.shr_s (global.get $y) (i32.const 8)) (i32.const ${margins.top})))
    ${selectFrame}
    (call $send (i32.const ${unacked}) (i32.const ${frame.byteLength - ACK_BYTES}) (i32.const 0)))

  ;; Handles the event at $at: its object, opcode, and arguments from $at + 8.
  (func $event (param $at i32)
    (local $object i32)
    (local $opcode i32)
    (local.set $object (i32.load (local.get $at)))
    (local.set $opcode (i32.load16_u offset=4 (local.get $at)))
    ;; xdg_toplevel.configure: a zero size leaves the choice to the client.
    (if (i32.and (i32.eq (local.get $object) (i32.const 12)) (i32.eqz (local.get $opcode)))
      (then
        (if (i32.load offset=8 (local.get $at))
          (then
            (call $resize
              (i32.load offset=8 (local.get $at))
              (i32.load offset=12 (local.get $at)))))))
    (if (i32.eq (local.get $object) (i32.const 14))
      (then (call $pointer (local.get $at) (local.get $opcode))))
    ;; xdg_toplevel.close
    (if (i32.and (i32.eq (local.get $object) (i32.const 12)) (i32.eq (local.get $opcode) (i32.const 1)))
      (then (call $proc_exit (i32.const 0))))
    ;; xdg_surface.configure
    (if (i32.and (i32.eq (local.get $object) (i32.const 11)) (i32.eqz (local.get $opcode)))
      (then
        (i32.store (i32.const ${Guest.Frame + ARGUMENTS}) (i32.load offset=8 (local.get $at)))
        ${selectFrame}
        (call $send (i32.const ${Guest.Frame}) (i32.const ${frame.byteLength}) (i32.const 0)))))

  (func (export "_start")
    (local $held i32)
    (local $at i32)
    (local $size i32)
    (call $check (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 0x0100)) (i32.const 1))
    (global.set $sock (i32.load (i32.const 0x0100)))
    (call $check (call $connect (global.get $sock) (i32.const 0) (i32.const ${address.byteLength})) (i32.const 2))
    (call $check (call $memfd_create (i32.const 0x0080) (i32.const 5) (i32.const 0) (i32.const 0x0104)) (i32.const 3))
    (call $paint)
    (call $send (i32.const ${Guest.Setup}) (i32.const ${setup.byteLength}) (i32.const 0))
    (call $send (i32.const ${Guest.Pool}) (i32.const ${pool.byteLength}) (i32.const 1))
    (loop $receive
      (call $check
        (call $recvmsg (global.get $sock)
          (i32.add (i32.const 0x1000) (local.get $held))
          (i32.sub (i32.const 0x2000) (local.get $held))
          (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0)
          (i32.const 0x0108) (i32.const 0x010c) (i32.const 0x0110))
        (i32.const 12))
      (call $check (i32.eqz (i32.load (i32.const 0x0108))) (i32.const 13))
      (local.set $held (i32.add (local.get $held) (i32.load (i32.const 0x0108))))
      (local.set $at (i32.const 0))
      (block $parsed
        (loop $next
          (br_if $parsed (i32.lt_u (i32.sub (local.get $held) (local.get $at)) (i32.const 8)))
          (local.set $size (i32.load16_u offset=0x1006 (local.get $at)))
          (br_if $parsed (i32.gt_u (local.get $size) (i32.sub (local.get $held) (local.get $at))))
          (call $event (i32.add (i32.const 0x1000) (local.get $at)))
          (local.set $at (i32.add (local.get $at) (local.get $size)))
          (br $next)))
      ;; An event cut short by the read waits at the front for the rest of it.
      (local.set $held (i32.sub (local.get $held) (local.get $at)))
      (memory.copy (i32.const 0x1000) (i32.add (i32.const 0x1000) (local.get $at)) (local.get $held))
      (br $receive)))
)
`
  const module = (await wabt()).parseWat('wayland-resizable.wat', wat, { bulk_memory: true })
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}
