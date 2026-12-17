import wabt from 'wabt'
import {
  InterfaceName as I,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSurfaceRequest,
  WpViewporterRequest,
  WpViewportRequest,
  XdgSurfaceRequest,
} from '../../src/compositor'
import {
  bindWaylandGlobal,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../wayland-helpers'
import { buildWaylandUnixAddr, toWatHex } from './wayland-client'

/** The content size the client opens at when the compositor leaves the size to it. */
export const RESIZABLE_CLIENT_SIZE = { width: 320, height: 240 } as const
export const RESIZABLE_CLIENT_TITLE = 'waffle-resizable'

const VIEWPORTER_GLOBAL = 8
const BUFFER_PX = 64
const POOL_BYTES = BUFFER_PX * BUFFER_PX * 4

const Guest = {
  Setup: 0x0200,
  Pool: 0x0600,
  Frame: 0x0700,
  Pixels: 0x4000,
} as const

/** Where the guest patches `Frame` before sending it: request arguments start 8 bytes in. */
const ACK_BYTES = 12
const FramePatch = {
  Serial: Guest.Frame + 8,
  Width: Guest.Frame + ACK_BYTES + 8,
  Height: Guest.Frame + ACK_BYTES + 12,
} as const

/**
 * A Wayland client that takes every size it is configured to, like a toolkit window: each
 * `xdg_surface.configure` is acknowledged and answered with one frame of that size. A 64x64
 * buffer is scaled to it through `wp_viewport`, so no size needs a new buffer. It exits on
 * `xdg_toplevel.close`.
 */
export async function buildWaylandResizableGuestWasm(): Promise<Uint8Array> {
  const address = buildWaylandUnixAddr()
  const setup = buildToplevelSetupBatch(RESIZABLE_CLIENT_TITLE, [
    bindWaylandGlobal(VIEWPORTER_GLOBAL, I.WpViewporter, 1, 6),
    encodeWaylandReq(6, I.WpViewporter, WpViewporterRequest.GetViewport, [7, 10]),
  ])
  const pool = concatWaylandBytes([
    encodeWaylandReq(4, I.WlShm, WlShmRequest.CreatePool, [20, 0, POOL_BYTES]),
    encodeWaylandReq(20, I.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      21,
      0,
      BUFFER_PX,
      BUFFER_PX,
      BUFFER_PX * 4,
      WlShmFormat.Xrgb8888,
    ]),
  ])
  const frame = concatWaylandBytes([
    encodeWaylandReq(11, I.XdgSurface, XdgSurfaceRequest.AckConfigure, [0]),
    encodeWaylandReq(7, I.WpViewport, WpViewportRequest.SetDestination, [
      RESIZABLE_CLIENT_SIZE.width,
      RESIZABLE_CLIENT_SIZE.height,
    ]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, BUFFER_PX, BUFFER_PX]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.Commit),
  ])

  const wat = `
(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "memfd_create" (func $memfd_create (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))

  (memory (export "memory") 2)
  (data (i32.const 0x0000) "${toWatHex(address)}")
  (data (i32.const 0x0080) "wlshm")
  (data (i32.const ${Guest.Setup}) "${toWatHex(setup)}")
  (data (i32.const ${Guest.Pool}) "${toWatHex(pool)}")
  (data (i32.const ${Guest.Frame}) "${toWatHex(frame)}")

  ;; Scratch: 0x0100 socket, 0x0104 memfd, 0x0108 length out, 0x010c flags out, 0x0110 fd count out,
  ;; 0x0120 iovec, 0x1000..0x2fff received events.
  (global $sock (mut i32) (i32.const 0))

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

  (func $paint
    (local $at i32)
    (loop $pixel
      (i32.store (i32.add (i32.const ${Guest.Pixels}) (local.get $at)) (i32.const 0xff10d040))
      (local.set $at (i32.add (local.get $at) (i32.const 4)))
      (br_if $pixel (i32.lt_u (local.get $at) (i32.const ${POOL_BYTES}))))
    (i32.store (i32.const 0x0120) (i32.const ${Guest.Pixels}))
    (i32.store (i32.const 0x0124) (i32.const ${POOL_BYTES}))
    (call $check
      (call $fd_pwrite (i32.load (i32.const 0x0104)) (i32.const 0x0120) (i32.const 1) (i64.const 0) (i32.const 0x0108))
      (i32.const 11)))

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
            (i32.store (i32.const ${FramePatch.Width}) (i32.load offset=8 (local.get $at)))
            (i32.store (i32.const ${FramePatch.Height}) (i32.load offset=12 (local.get $at)))))))
    ;; xdg_toplevel.close
    (if (i32.and (i32.eq (local.get $object) (i32.const 12)) (i32.eq (local.get $opcode) (i32.const 1)))
      (then (call $proc_exit (i32.const 0))))
    ;; xdg_surface.configure
    (if (i32.and (i32.eq (local.get $object) (i32.const 11)) (i32.eqz (local.get $opcode)))
      (then
        (i32.store (i32.const ${FramePatch.Serial}) (i32.load offset=8 (local.get $at)))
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
