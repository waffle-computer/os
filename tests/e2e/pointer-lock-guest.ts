import wabt from 'wabt'
import {
  InterfaceName,
  WlCallbackEvent,
  WlDisplayRequest,
  WlPointerButtonState,
  WlPointerEvent,
  WlSeatRequest,
  WlShmRequest,
  XdgToplevelEvent,
  ZwpLockedPointerV1Event,
  ZwpPointerConstraintsV1Lifetime,
  ZwpPointerConstraintsV1Request,
  ZwpRelativePointerManagerV1Request,
  ZwpRelativePointerV1Event,
} from '../../src/compositor/index'
import {
  bindWaylandGlobal,
  buildShmFrameBatch,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../wayland-helpers'
import { buildWaylandUnixAddr, toWatHex } from './wayland-client'

export const POINTER_LOCK_TITLE = 'waffle-pointer-lock'

/** Lines the guest prints to its terminal as protocol events arrive. */
export const PointerLockMarker = {
  Locked: 'P4:locked',
  Relative: 'P4:relative',
  Unlocked: 'P4:unlocked',
  /** A `wl_pointer.button` press that arrived while the lock was held. */
  LockedPress: 'P4:locked-press',
  /** The compositor has processed the lock request on the mapped surface. */
  Ready: 'P4:ready',
  /** A `wl_pointer.leave`, printed each time one arrives. */
  Left: 'P4:left',
} as const

/** Byte offset of `wl_pointer.button`'s `state` argument: header, serial, time, button. */
const BUTTON_STATE_OFFSET = 20

const ObjectId = {
  Display: 1,
  Surface: 10,
  XdgSurface: 11,
  Toplevel: 12,
  ShmPool: 20,
  FrameCallback: 30,
  ReadyCallback: 31,
  Seat: 40,
  Pointer: 41,
  RelativeManager: 42,
  Constraints: 43,
  RelativePointer: 44,
  LockedPointer: 45,
} as const

const GlobalName = {
  Seat: 6,
  RelativeManager: 13,
  Constraints: 14,
} as const

const SEAT_VERSION = 7
const SURFACE_SIZE = 64
const SURFACE_BYTES = SURFACE_SIZE * SURFACE_SIZE * 4

const Region = {
  Setup: 0x0200,
  CreatePool: 0x0600,
  Frame: 0x0700,
  Constraints: 0x0900,
  Markers: 0x0c00,
  End: 0x1000,
} as const

/** `$recv` fills 0x1000..0x1fff, right after the static data. */
const RECV_BUFFER = Region.End

function marker(text: string): Uint8Array {
  return new TextEncoder().encode(`${text}\n`)
}

/**
 * Assemble a Wasm Wayland guest that maps a 64x64 toplevel, binds `zwp_relative_pointer_manager_v1`
 * and `zwp_pointer_constraints_v1`, and requests a persistent lock on its surface. It prints a
 * marker once the compositor has processed that request, then for `locked`, the first
 * `relative_motion`, the first button press while locked and `unlocked`. It exits on
 * `xdg_toplevel.close`.
 */
export async function buildPointerLockGuestWasm(): Promise<Uint8Array> {
  const addrBytes = buildWaylandUnixAddr()
  const setup = concatWaylandBytes([
    buildToplevelSetupBatch(POINTER_LOCK_TITLE),
    bindWaylandGlobal(GlobalName.Seat, InterfaceName.WlSeat, SEAT_VERSION, ObjectId.Seat),
    bindWaylandGlobal(
      GlobalName.RelativeManager,
      InterfaceName.ZwpRelativePointerManagerV1,
      1,
      ObjectId.RelativeManager,
    ),
    bindWaylandGlobal(
      GlobalName.Constraints,
      InterfaceName.ZwpPointerConstraintsV1,
      1,
      ObjectId.Constraints,
    ),
  ])
  const createPool = encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [
    ObjectId.ShmPool,
    0,
    SURFACE_BYTES,
  ])
  const frame = buildShmFrameBatch(0, SURFACE_SIZE, [0, 0, SURFACE_SIZE, SURFACE_SIZE])
  const constraints = concatWaylandBytes([
    encodeWaylandReq(ObjectId.Seat, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [
      ObjectId.Pointer,
    ]),
    encodeWaylandReq(
      ObjectId.RelativeManager,
      InterfaceName.ZwpRelativePointerManagerV1,
      ZwpRelativePointerManagerV1Request.GetRelativePointer,
      [ObjectId.RelativePointer, ObjectId.Pointer],
    ),
    encodeWaylandReq(
      ObjectId.Constraints,
      InterfaceName.ZwpPointerConstraintsV1,
      ZwpPointerConstraintsV1Request.LockPointer,
      [
        ObjectId.LockedPointer,
        ObjectId.Surface,
        ObjectId.Pointer,
        0,
        ZwpPointerConstraintsV1Lifetime.Persistent,
      ],
    ),
    encodeWaylandReq(ObjectId.Display, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [
      ObjectId.ReadyCallback,
    ]),
  ])
  const locked = marker(PointerLockMarker.Locked)
  const relative = marker(PointerLockMarker.Relative)
  const unlocked = marker(PointerLockMarker.Unlocked)
  const lockedPress = marker(PointerLockMarker.LockedPress)
  const ready = marker(PointerLockMarker.Ready)
  const left = marker(PointerLockMarker.Left)
  const markerAt = {
    locked: Region.Markers,
    relative: Region.Markers + 0x40,
    unlocked: Region.Markers + 0x80,
    lockedPress: Region.Markers + 0xc0,
    ready: Region.Markers + 0x100,
    left: Region.Markers + 0x140,
  }
  const sized: [number, number, number][] = [
    [Region.Setup, setup.byteLength, Region.CreatePool],
    [Region.CreatePool, createPool.byteLength, Region.Frame],
    [Region.Frame, frame.byteLength, Region.Constraints],
    [Region.Constraints, constraints.byteLength, Region.Markers],
  ]
  for (const [start, length, limit] of sized) {
    if (start + length > limit) throw new Error(`guest batch at ${start} overflows ${limit}`)
  }

  const wat = `
(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "memfd_create" (func $memfd_create (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))

  (memory (export "memory") 2)

  (data (i32.const 0x0000) "${toWatHex(addrBytes)}")
  (data (i32.const 0x0080) "wlshm")
  (data (i32.const ${Region.Setup}) "${toWatHex(setup)}")
  (data (i32.const ${Region.CreatePool}) "${toWatHex(createPool)}")
  (data (i32.const ${Region.Frame}) "${toWatHex(frame)}")
  (data (i32.const ${Region.Constraints}) "${toWatHex(constraints)}")
  (data (i32.const ${markerAt.locked}) "${toWatHex(locked)}")
  (data (i32.const ${markerAt.relative}) "${toWatHex(relative)}")
  (data (i32.const ${markerAt.unlocked}) "${toWatHex(unlocked)}")
  (data (i32.const ${markerAt.lockedPress}) "${toWatHex(lockedPress)}")
  (data (i32.const ${markerAt.ready}) "${toWatHex(ready)}")
  (data (i32.const ${markerAt.left}) "${toWatHex(left)}")

  ;; Scratch: 0x0100 sockFd, 0x0104 memfd, 0x0108 outLen, 0x010c outFlags, 0x0110 outCount,
  ;; 0x0120 iovec. 0x1000..0x1fff recv buffer. 0x4000.. pixels.

  (func $send_all (param $fd i32) (param $ptr i32) (param $len i32) (param $fds_ptr i32) (param $fd_count i32)
    (local $sent i32)
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $sent) (local.get $len)))
        (if (call $sendmsg (local.get $fd)
              (i32.add (local.get $ptr) (local.get $sent))
              (i32.sub (local.get $len) (local.get $sent))
              (i32.const 0) (i32.const 0) (i32.const 0)
              (local.get $fds_ptr) (local.get $fd_count) (i32.const 0x0108))
          (then (call $proc_exit (i32.const 10))))
        (local.set $fds_ptr (i32.const 0))
        (local.set $fd_count (i32.const 0))
        (if (i32.eqz (i32.load (i32.const 0x0108))) (then (call $proc_exit (i32.const 11))))
        (local.set $sent (i32.add (local.get $sent) (i32.load (i32.const 0x0108))))
        (br $loop))))

  (func $say (param $ptr i32) (param $len i32)
    (i32.store (i32.const 0x0120) (local.get $ptr))
    (i32.store (i32.const 0x0124) (local.get $len))
    (drop (call $fd_write (i32.const 1) (i32.const 0x0120) (i32.const 1) (i32.const 0x0108))))

  (func $recv (param $fd i32) (result i32)
    (if (call $recvmsg (local.get $fd) (i32.const 0x1000) (i32.const 4096)
          (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0)
          (i32.const 0x0108) (i32.const 0x010c) (i32.const 0x0110))
      (then (return (i32.const 0))))
    (i32.load (i32.const 0x0108)))

  ;; Returns the first payload word of event (obj, op), or 1 when it has none, or 0 on EOF.
  (func $wait_event (param $fd i32) (param $target_obj i32) (param $target_op i32) (result i32)
    (local $n i32) (local $off i32) (local $word i32) (local $sz i32)
    (loop $recv_loop
      (local.set $n (call $recv (local.get $fd)))
      (if (i32.eqz (local.get $n)) (then (return (i32.const 0))))
      (local.set $off (i32.const 0))
      (block $chunk_done
        (loop $parse
          (br_if $chunk_done (i32.gt_u (i32.add (local.get $off) (i32.const 8)) (local.get $n)))
          (local.set $word (i32.load (i32.add (i32.const 0x1004) (local.get $off))))
          (local.set $sz (i32.shr_u (local.get $word) (i32.const 16)))
          (br_if $chunk_done (i32.lt_u (local.get $sz) (i32.const 8)))
          (if (i32.and
                (i32.eq (i32.load (i32.add (i32.const 0x1000) (local.get $off))) (local.get $target_obj))
                (i32.eq (i32.and (local.get $word) (i32.const 0xffff)) (local.get $target_op)))
            (then
              (if (i32.ge_u (local.get $sz) (i32.const 12))
                (then (return (i32.load (i32.add (i32.const 0x1008) (local.get $off))))))
              (return (i32.const 1))))
          (local.set $off (i32.add (local.get $off) (local.get $sz)))
          (br $parse)))
      (br $recv_loop))
    (i32.const 0))

  ;; Prints a marker per constraint event until xdg_toplevel.close or EOF.
  (func $event_loop (param $fd i32)
    (local $n i32) (local $off i32) (local $obj i32) (local $op i32) (local $sz i32) (local $saw_rel i32)
    (local $held i32) (local $saw_press i32)
    (loop $recv_loop
      (local.set $n (call $recv (local.get $fd)))
      (if (i32.eqz (local.get $n)) (then (return)))
      (local.set $off (i32.const 0))
      (block $chunk_done
        (loop $parse
          (br_if $chunk_done (i32.gt_u (i32.add (local.get $off) (i32.const 8)) (local.get $n)))
          (local.set $obj (i32.load (i32.add (i32.const 0x1000) (local.get $off))))
          (local.set $op (i32.and (i32.load (i32.add (i32.const 0x1004) (local.get $off))) (i32.const 0xffff)))
          (local.set $sz (i32.shr_u (i32.load (i32.add (i32.const 0x1004) (local.get $off))) (i32.const 16)))
          (br_if $chunk_done (i32.lt_u (local.get $sz) (i32.const 8)))
          (if (i32.and (i32.eq (local.get $obj) (i32.const ${ObjectId.LockedPointer}))
                       (i32.eq (local.get $op) (i32.const ${ZwpLockedPointerV1Event.Locked})))
            (then
              (local.set $held (i32.const 1))
              (call $say (i32.const ${markerAt.locked}) (i32.const ${locked.byteLength}))))
          (if (i32.and (i32.eq (local.get $obj) (i32.const ${ObjectId.LockedPointer}))
                       (i32.eq (local.get $op) (i32.const ${ZwpLockedPointerV1Event.Unlocked})))
            (then
              (local.set $held (i32.const 0))
              (call $say (i32.const ${markerAt.unlocked}) (i32.const ${unlocked.byteLength}))))
          (if (i32.and
                (i32.and (local.get $held) (i32.eqz (local.get $saw_press)))
                (i32.and
                  (i32.and (i32.eq (local.get $obj) (i32.const ${ObjectId.Pointer}))
                           (i32.eq (local.get $op) (i32.const ${WlPointerEvent.Button})))
                  (i32.eq
                    (i32.load (i32.add (i32.const ${RECV_BUFFER + BUTTON_STATE_OFFSET}) (local.get $off)))
                    (i32.const ${WlPointerButtonState.Pressed}))))
            (then
              (local.set $saw_press (i32.const 1))
              (call $say (i32.const ${markerAt.lockedPress}) (i32.const ${lockedPress.byteLength}))))
          (if (i32.and
                (i32.eqz (local.get $saw_rel))
                (i32.and (i32.eq (local.get $obj) (i32.const ${ObjectId.RelativePointer}))
                         (i32.eq (local.get $op) (i32.const ${ZwpRelativePointerV1Event.RelativeMotion}))))
            (then
              (local.set $saw_rel (i32.const 1))
              (call $say (i32.const ${markerAt.relative}) (i32.const ${relative.byteLength}))))
          (if (i32.and (i32.eq (local.get $obj) (i32.const ${ObjectId.Pointer}))
                       (i32.eq (local.get $op) (i32.const ${WlPointerEvent.Leave})))
            (then (call $say (i32.const ${markerAt.left}) (i32.const ${left.byteLength}))))
          (if (i32.and (i32.eq (local.get $obj) (i32.const ${ObjectId.Toplevel}))
                       (i32.eq (local.get $op) (i32.const ${XdgToplevelEvent.Close})))
            (then (return)))
          (local.set $off (i32.add (local.get $off) (local.get $sz)))
          (br $parse)))
      (br $recv_loop)))

  (func $fill (param $bgra i32)
    (local $i i32)
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $i) (i32.const ${SURFACE_BYTES})))
        (i32.store (i32.add (i32.const 0x4000) (local.get $i)) (local.get $bgra))
        (local.set $i (i32.add (local.get $i) (i32.const 4)))
        (br $loop))))

  (func (export "_start")
    (local $sock i32)
    (local $memfd i32)
    (if (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 0x0100))
      (then (call $proc_exit (i32.const 1))))
    (local.set $sock (i32.load (i32.const 0x0100)))
    (if (call $connect (local.get $sock) (i32.const 0x0000) (i32.const ${addrBytes.byteLength}))
      (then (call $proc_exit (i32.const 2))))
    (if (call $memfd_create (i32.const 0x0080) (i32.const 5) (i32.const 0) (i32.const 0x0104))
      (then (call $proc_exit (i32.const 3))))
    (local.set $memfd (i32.load (i32.const 0x0104)))

    (call $fill (i32.const 0xff306030))
    (i32.store (i32.const 0x0120) (i32.const 0x4000))
    (i32.store (i32.const 0x0124) (i32.const ${SURFACE_BYTES}))
    (if (call $fd_pwrite (local.get $memfd) (i32.const 0x0120) (i32.const 1) (i64.const 0) (i32.const 0x0108))
      (then (call $proc_exit (i32.const 12))))

    (call $send_all (local.get $sock) (i32.const ${Region.Setup}) (i32.const ${setup.byteLength}) (i32.const 0) (i32.const 0))
    (i32.store (i32.const ${Region.Frame + 8})
      (call $wait_event (local.get $sock) (i32.const ${ObjectId.XdgSurface}) (i32.const 0)))
    (call $send_all (local.get $sock) (i32.const ${Region.CreatePool}) (i32.const ${createPool.byteLength}) (i32.const 0x0104) (i32.const 1))
    (call $send_all (local.get $sock) (i32.const ${Region.Frame}) (i32.const ${frame.byteLength}) (i32.const 0) (i32.const 0))
    (drop (call $wait_event (local.get $sock) (i32.const ${ObjectId.FrameCallback}) (i32.const 0)))
    (call $send_all (local.get $sock) (i32.const ${Region.Constraints}) (i32.const ${constraints.byteLength}) (i32.const 0) (i32.const 0))
    ;; The sync reply follows the lock request, so the compositor has processed it.
    (drop (call $wait_event (local.get $sock) (i32.const ${ObjectId.ReadyCallback}) (i32.const ${WlCallbackEvent.Done})))
    (call $say (i32.const ${markerAt.ready}) (i32.const ${ready.byteLength}))

    (call $event_loop (local.get $sock))
    (drop (call $fd_close (local.get $memfd)))
    (drop (call $fd_close (local.get $sock)))
    (call $proc_exit (i32.const 0)))
)
`
  const module = (await wabt()).parseWat('pointer-lock-guest.wat', wat)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}
