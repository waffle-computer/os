import wabt from 'wabt'
import {
  InterfaceName,
  WlCompositorRequest,
  WlDataDeviceManagerRequest,
  WlDataDeviceRequest,
  WlDataOfferRequest,
  WlDataSourceRequest,
  WlPointerRequest,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSurfaceRequest,
  XdgPopupRequest,
  XdgPositionerAnchor,
  XdgPositionerGravity,
  XdgPositionerRequest,
  XdgSurfaceRequest,
  XdgWmBaseEvent,
  XdgWmBaseRequest,
  ZwpTextInputManagerV3Request,
  ZwpTextInputV3Request,
} from '../../src/compositor/index'
import {
  bindWaylandGlobal,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../wayland-helpers'
import type { Rect } from '../../src/compositor'
import { buildWaylandUnixAddr, toWatHex } from './wayland-client'

/** Which part of each surface the guest declares as its window, when not all of it. */
export interface InteractiveGuestGeometry {
  readonly window: Rect
  readonly popup: Rect
}

const setGeometry = (xdgSurface: number, rect: Rect | undefined) =>
  rect
    ? encodeWaylandReq(xdgSurface, InterfaceName.XdgSurface, XdgSurfaceRequest.SetWindowGeometry, [
        rect.x,
        rect.y,
        rect.width,
        rect.height,
      ])
    : new Uint8Array()

/** When a text field of the app takes typing. The app binds the text input in every case. */
export const TextField = {
  /** As soon as the app reads that it has the keyboard. */
  AtOnce: 'at-once',
  /** When it gets to the focus in its own event queue, after it answered a ping, as GTK does. */
  AfterPing: 'after-ping',
  Never: 'never',
} as const

export interface InteractiveGuestOptions {
  readonly textField?: (typeof TextField)[keyof typeof TextField]
  /** Prints each keymap that arrives, after its `KEYMAP_OK`. */
  readonly printsKeymaps?: boolean
  /** The Linux code, in two digits, of the key whose presses it prints: X if absent. */
  readonly printsKey?: number
}

/** Long enough for the page to lay out and draw between the app's answer and its text field. */
const QUEUE_DELAY_NS = 100_000_000n
const CLOCK_MONOTONIC = 1
const KEY_X = 45

/** Free memory behind the pixels, with room for any keymap. */
const KEYMAP_BUFFER = 0x8000
/** Prints what is in the file `$rx_fd`, but not the zero byte at its end. */
const PRINT_KEYMAP = `
                    (local.set $str_len (i32.load (i32.add (i32.const 0x100c) (local.get $off))))
                    (i32.store (i32.const 0x0120) (i32.const ${KEYMAP_BUFFER}))
                    (i32.store (i32.const 0x0124) (local.get $str_len))
                    (if (call $fd_pread (local.get $rx_fd) (i32.const 0x0120) (i32.const 1) (i64.const 0) (i32.const 0x0108))
                      (then (call $proc_exit (i32.const 12)))
                    )
                    (call $write_fd (i32.const 1) (i32.const ${KEYMAP_BUFFER}) (i32.sub (local.get $str_len) (i32.const 1)))`

/** A `poll_oneoff` subscription that ends after `ns`. */
function sleepSubscription(ns: bigint): Uint8Array {
  const view = new DataView(new ArrayBuffer(48))
  view.setUint32(16, CLOCK_MONOTONIC, true)
  view.setBigUint64(24, ns, true)
  return new Uint8Array(view.buffer)
}

/**
 * Assemble a real Wasm Wayland interactive guest exercising:
 * - wl_keyboard.keymap (XKB v1 FD received over SCM_RIGHTS)
 * - wl_pointer.set_cursor (16x16 SHM cursor surface with hotspot 5,7)
 * - xdg_popup (32x32 popup positioned outside window bounds, destroyed on popup_done)
 * - zwp_text_input_v3 (enable + cursor rect + UTF-8 commit_string echoed to stdout)
 * - wl_data_device selection (exports "GUEST_CLIP_PAYLOAD" over host clipboard pipe FD)
 */
export async function buildWaylandInteractiveGuestWasm(
  geometry?: InteractiveGuestGeometry,
  {
    textField = TextField.AtOnce,
    printsKeymaps = false,
    printsKey = KEY_X,
  }: InteractiveGuestOptions = {},
): Promise<Uint8Array> {
  const addrBytes = buildWaylandUnixAddr()

  const batch1 = concatWaylandBytes([
    buildToplevelSetupBatch('waffle-interactive'),
    bindWaylandGlobal(6, InterfaceName.WlSeat, 7, 6),
    bindWaylandGlobal(7, InterfaceName.WlDataDeviceManager, 3, 7),
    bindWaylandGlobal(11, InterfaceName.ZwpTextInputManagerV3, 1, 8),
    encodeWaylandReq(6, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [13]),
    encodeWaylandReq(6, InterfaceName.WlSeat, WlSeatRequest.GetKeyboard, [14]),
    encodeWaylandReq(
      7,
      InterfaceName.WlDataDeviceManager,
      WlDataDeviceManagerRequest.GetDataDevice,
      [15, 6],
    ),
    encodeWaylandReq(
      8,
      InterfaceName.ZwpTextInputManagerV3,
      ZwpTextInputManagerV3Request.GetTextInput,
      [16, 6],
    ),
    encodeWaylandReq(3, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [17]),
    encodeWaylandReq(3, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [18]),
  ])

  const createPoolMsg = encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [
    20,
    0,
    64 * 64 * 4,
  ])

  // Main configure response: ack_configure(serial at offset 8), create main/cursor/popup buffers,
  // commit main surface (10), commit cursor surface (17), and create popup (24).
  const batchMainMap = concatWaylandBytes([
    encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [0]),
    encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      21,
      0,
      64,
      64,
      64 * 4,
      WlShmFormat.Xrgb8888,
    ]),
    encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      22,
      0,
      16,
      16,
      16 * 4,
      WlShmFormat.Argb8888,
    ]),
    encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      26,
      0,
      32,
      32,
      32 * 4,
      WlShmFormat.Xrgb8888,
    ]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, 64, 64]),
    setGeometry(11, geometry?.window),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
    encodeWaylandReq(17, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [22, 0, 0]),
    encodeWaylandReq(17, InterfaceName.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, 16, 16]),
    encodeWaylandReq(17, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
    encodeWaylandReq(5, InterfaceName.XdgWmBase, XdgWmBaseRequest.CreatePositioner, [19]),
    encodeWaylandReq(19, InterfaceName.XdgPositioner, XdgPositionerRequest.SetSize, [24, 26]),
    encodeWaylandReq(
      19,
      InterfaceName.XdgPositioner,
      XdgPositionerRequest.SetAnchorRect,
      [32, 28, 16, 16],
    ),
    encodeWaylandReq(19, InterfaceName.XdgPositioner, XdgPositionerRequest.SetAnchor, [
      XdgPositionerAnchor.BottomRight,
    ]),
    encodeWaylandReq(19, InterfaceName.XdgPositioner, XdgPositionerRequest.SetGravity, [
      XdgPositionerGravity.BottomRight,
    ]),
    encodeWaylandReq(5, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [23, 18]),
    encodeWaylandReq(23, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [24, 11, 19]),
    encodeWaylandReq(18, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
  ])

  // Popup configure response: ack_configure(serial at offset 8), attach buffer 26, commit(18).
  const batchPopupMap = concatWaylandBytes([
    encodeWaylandReq(23, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [0]),
    encodeWaylandReq(18, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [26, 0, 0]),
    encodeWaylandReq(18, InterfaceName.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, 32, 32]),
    setGeometry(23, geometry?.popup),
    encodeWaylandReq(18, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
  ])

  // wl_pointer.set_cursor(serial at offset 8, surface 17, hotspotX 5, hotspotY 7)
  const batchSetCursor = encodeWaylandReq(
    13,
    InterfaceName.WlPointer,
    WlPointerRequest.SetCursor,
    [0, 17, 5, 7],
  )

  // zwp_text_input_v3 enable + cursor rect + commit
  const batchEnableIme = concatWaylandBytes([
    encodeWaylandReq(16, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Enable),
    encodeWaylandReq(
      16,
      InterfaceName.ZwpTextInputV3,
      ZwpTextInputV3Request.SetCursorRectangle,
      [8, 10, 2, 16],
    ),
    encodeWaylandReq(16, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Request.Commit),
  ])
  const enable = `(call $send_all (local.get $sock) (i32.const 0x0a80) (i32.const ${batchEnableIme.byteLength}) (i32.const 0) (i32.const 0))`
  const onTextInputEnter = {
    [TextField.AtOnce]: enable,
    [TextField.AfterPing]: '(i32.store (i32.const 0x0130) (i32.const 1))',
    [TextField.Never]: '',
  }[textField]
  const afterPong =
    textField === TextField.AfterPing
      ? `(if (i32.load (i32.const 0x0130))
                  (then
                    (i32.store (i32.const 0x0130) (i32.const 0))
                    (drop (call $poll_oneoff (i32.const 0x0d40) (i32.const 0x0d80) (i32.const 1) (i32.const 0x0108)))
                    ${enable}
                  )
                )`
      : ''

  // xdg_wm_base.pong(serial at offset 8)
  const batchPong = encodeWaylandReq(5, InterfaceName.XdgWmBase, XdgWmBaseRequest.Pong, [0])

  // Create data source + offer + set_selection (serial patched at offset setSelSerialOff)
  const createSourcePart = concatWaylandBytes([
    encodeWaylandReq(
      7,
      InterfaceName.WlDataDeviceManager,
      WlDataDeviceManagerRequest.CreateDataSource,
      [25],
    ),
    encodeWaylandReq(25, InterfaceName.WlDataSource, WlDataSourceRequest.Offer, [
      'text/plain;charset=utf-8',
    ]),
  ])
  const setSelPart = encodeWaylandReq(
    15,
    InterfaceName.WlDataDevice,
    WlDataDeviceRequest.SetSelection,
    [25, 0],
  )
  const grabPopupPart = encodeWaylandReq(24, InterfaceName.XdgPopup, XdgPopupRequest.Grab, [6, 0])
  const batchSetSelection = concatWaylandBytes([createSourcePart, setSelPart, grabPopupPart])
  const setSelSerialOff = createSourcePart.byteLength + 12
  const grabSerialOff = createSourcePart.byteLength + setSelPart.byteLength + 12

  // Popup destroy on popup_done
  const batchDestroyPopup = concatWaylandBytes([
    encodeWaylandReq(24, InterfaceName.XdgPopup, XdgPopupRequest.Destroy),
    encodeWaylandReq(23, InterfaceName.XdgSurface, XdgSurfaceRequest.Destroy),
    encodeWaylandReq(18, InterfaceName.WlSurface, WlSurfaceRequest.Destroy),
  ])

  // Template wl_data_offer.receive("text/plain;charset=utf-8", fd) — objectId patched at 0x0c80
  const receiveTemplate = encodeWaylandReq(
    0,
    InterfaceName.WlDataOffer,
    WlDataOfferRequest.Receive,
    ['text/plain;charset=utf-8', 0],
  )

  const wat = `
(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "memfd_create" (func $memfd_create (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pread" (func $fd_pread (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))

  (memory (export "memory") 2)

  (data (i32.const 0x0000) "${toWatHex(addrBytes)}")
  (data (i32.const 0x0080) "wlshm")
  (data (i32.const 0x0090) "KEYMAP_OK\\0a")
  (data (i32.const 0x00a0) "IME_COMMIT:")
  (data (i32.const 0x00b0) "\\0a")
  (data (i32.const 0x00c0) "GUEST_CLIP_PAYLOAD")
  (data (i32.const 0x00e0) "KEY_EVDEV_${printsKey}\\0a")
  (data (i32.const 0x00f0) "CTRL_V_OK\\0a")
  (data (i32.const 0x0190) "PASTE_RX:")

  (data (i32.const 0x0200) "${toWatHex(batch1)}")
  (data (i32.const 0x0500) "${toWatHex(createPoolMsg)}")
  (data (i32.const 0x0600) "${toWatHex(batchMainMap)}")
  (data (i32.const 0x0900) "${toWatHex(batchPopupMap)}")
  (data (i32.const 0x0a00) "${toWatHex(batchSetCursor)}")
  (data (i32.const 0x0a80) "${toWatHex(batchEnableIme)}")
  (data (i32.const 0x0b00) "${toWatHex(batchSetSelection)}")
  (data (i32.const 0x0c00) "${toWatHex(batchDestroyPopup)}")
  (data (i32.const 0x0c80) "${toWatHex(receiveTemplate)}")
  (data (i32.const 0x0d00) "${toWatHex(batchPong)}")
  (data (i32.const 0x0d40) "${toWatHex(sleepSubscription(QUEUE_DELAY_NS))}")

  ;; 0x0100: sockFd, 0x0104: memfd, 0x0108: outLen, 0x010c: outFlags, 0x0110: outFdCount
  ;; 0x0114: mainMapped, 0x0118: selectionPublished, 0x011c: popupDestroyed
  ;; 0x0120: iovec { ptr, len }, 0x0128: depressedMods, 0x012c: currentOfferId
  ;; 0x0140..0x017f: received FDs array (up to 16 i32s)
  ;; 0x0180: pipeReadFd, 0x0184: pipeWriteFd
  ;; 0x0130: the focus waits in the queue, 0x0d80: poll_oneoff event
  ;; 0x1000..0x2fff: recv buffer
  ;; 0x3000..0x30ff: paste read buffer
  ;; 0x4000..0x7fff: 64x64 BGRA pixel buffer (16384 bytes)

  (func $write_fd (param $fd i32) (param $ptr i32) (param $len i32)
    (i32.store (i32.const 0x0120) (local.get $ptr))
    (i32.store (i32.const 0x0124) (local.get $len))
    (drop (call $fd_write (local.get $fd) (i32.const 0x0120) (i32.const 1) (i32.const 0x0108)))
  )

  (func $send_all (param $fd i32) (param $ptr i32) (param $len i32) (param $fds_ptr i32) (param $fd_count i32)
    (local $sent i32)
    (local $n i32)
    (local.set $sent (i32.const 0))
    (block $done
      (loop $loop
        (br_if $done (i32.ge_u (local.get $sent) (local.get $len)))
        (if (call $sendmsg
              (local.get $fd)
              (i32.add (local.get $ptr) (local.get $sent))
              (i32.sub (local.get $len) (local.get $sent))
              (i32.const 0) (i32.const 0) (i32.const 0)
              (local.get $fds_ptr) (local.get $fd_count)
              (i32.const 0x0108))
          (then (call $proc_exit (i32.const 10)))
        )
        (local.set $fds_ptr (i32.const 0))
        (local.set $fd_count (i32.const 0))
        (local.set $n (i32.load (i32.const 0x0108)))
        (if (i32.eqz (local.get $n)) (then (call $proc_exit (i32.const 11))))
        (local.set $sent (i32.add (local.get $sent) (local.get $n)))
        (br $loop)
      )
    )
  )

  (func (export "_start")
    (local $sock i32)
    (local $memfd i32)
    (local $i i32)
    (local $n i32)
    (local $off i32)
    (local $obj i32)
    (local $word i32)
    (local $op i32)
    (local $sz i32)
    (local $fd_idx i32)
    (local $fd_cnt i32)
    (local $rx_fd i32)
    (local $str_len i32)

    ;; Connect to /run/user/1000/wayland-0
    (if (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 0x0100))
      (then (call $proc_exit (i32.const 1)))
    )
    (local.set $sock (i32.load (i32.const 0x0100)))
    (if (call $connect (local.get $sock) (i32.const 0x0000) (i32.const ${addrBytes.byteLength}))
      (then (call $proc_exit (i32.const 2)))
    )

    ;; Create memfd and paint 64x64 green (BGRA: B=0x40, G=0xd0, R=0x10, A=0xff => 0xff10d040)
    (if (call $memfd_create (i32.const 0x0080) (i32.const 5) (i32.const 0) (i32.const 0x0104))
      (then (call $proc_exit (i32.const 3)))
    )
    (local.set $memfd (i32.load (i32.const 0x0104)))
    (local.set $i (i32.const 0))
    (block $fill_done
      (loop $fill_loop
        (br_if $fill_done (i32.ge_u (local.get $i) (i32.const 16384)))
        (i32.store (i32.add (i32.const 0x4000) (local.get $i)) (i32.const 0xff10d040))
        (local.set $i (i32.add (local.get $i) (i32.const 4)))
        (br $fill_loop)
      )
    )
    (i32.store (i32.const 0x0120) (i32.const 0x4000))
    (i32.store (i32.const 0x0124) (i32.const 16384))
    (if (call $fd_pwrite (local.get $memfd) (i32.const 0x0120) (i32.const 1) (i64.const 0) (i32.const 0x0108))
      (then (call $proc_exit (i32.const 4)))
    )

    ;; Send initial globals + surfaces + wl_shm.create_pool with memfd
    (call $send_all (local.get $sock) (i32.const 0x0200) (i32.const ${batch1.byteLength}) (i32.const 0) (i32.const 0))
    (call $send_all (local.get $sock) (i32.const 0x0500) (i32.const ${createPoolMsg.byteLength}) (i32.const 0x0104) (i32.const 1))

    ;; Main Wayland event loop
    (block $exit_loop
      (loop $recv_loop
        (if (call $recvmsg
              (local.get $sock)
              (i32.const 0x1000) (i32.const 8192)
              (i32.const 0) (i32.const 0) (i32.const 0)
              (i32.const 0x0140) (i32.const 16)
              (i32.const 0x0108) (i32.const 0x010c) (i32.const 0x0110))
          (then (br $exit_loop))
        )
        (local.set $n (i32.load (i32.const 0x0108)))
        (br_if $exit_loop (i32.eqz (local.get $n)))
        (local.set $fd_cnt (i32.load (i32.const 0x0110)))
        (local.set $fd_idx (i32.const 0))
        (local.set $off (i32.const 0))

        (block $scan_done
          (loop $scan_loop
            (br_if $scan_done (i32.gt_u (i32.add (local.get $off) (i32.const 8)) (local.get $n)))
            (local.set $obj (i32.load (i32.add (i32.const 0x1000) (local.get $off))))
            (local.set $word (i32.load (i32.add (i32.const 0x1004) (local.get $off))))
            (local.set $op (i32.and (local.get $word) (i32.const 0xffff)))
            (local.set $sz (i32.shr_u (local.get $word) (i32.const 16)))
            (br_if $scan_done (i32.lt_u (local.get $sz) (i32.const 8)))
            (br_if $scan_done (i32.gt_u (i32.add (local.get $off) (local.get $sz)) (local.get $n)))

            ;; 1) wl_keyboard(14).keymap(op 0): format, size, + 1 FD
            (if (i32.and (i32.eq (local.get $obj) (i32.const 14)) (i32.eq (local.get $op) (i32.const 0)))
              (then
                (if (i32.lt_u (local.get $fd_idx) (local.get $fd_cnt))
                  (then
                    (local.set $rx_fd (i32.load (i32.add (i32.const 0x0140) (i32.shl (local.get $fd_idx) (i32.const 2)))))
                    (local.set $fd_idx (i32.add (local.get $fd_idx) (i32.const 1)))
                    (if (i32.gt_u (i32.load (i32.add (i32.const 0x100c) (local.get $off))) (i32.const 100))
                      (then (call $write_fd (i32.const 1) (i32.const 0x0090) (i32.const 10)))
                    )
                    ${printsKeymaps ? PRINT_KEYMAP : ''}
                    (drop (call $fd_close (local.get $rx_fd)))
                  )
                )
              )
            )

            ;; 2) xdg_surface(11).configure(op 0): ack + map main + cursor + popup once
            (if (i32.and (i32.eq (local.get $obj) (i32.const 11)) (i32.eq (local.get $op) (i32.const 0)))
              (then
                (if (i32.eqz (i32.load (i32.const 0x0114)))
                  (then
                    (i32.store (i32.const 0x0114) (i32.const 1))
                    (i32.store (i32.const 0x0608) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                    (call $send_all (local.get $sock) (i32.const 0x0600) (i32.const ${batchMainMap.byteLength}) (i32.const 0) (i32.const 0))
                  )
                )
              )
            )

            ;; 3) popup xdg_surface(23).configure(op 0): ack + map popup
            (if (i32.and (i32.eq (local.get $obj) (i32.const 23)) (i32.eq (local.get $op) (i32.const 0)))
              (then
                (i32.store (i32.const 0x0908) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                (call $send_all (local.get $sock) (i32.const 0x0900) (i32.const ${batchPopupMap.byteLength}) (i32.const 0) (i32.const 0))
              )
            )

            ;; 4) wl_pointer(13).enter(op 0): set custom cursor (hotspot 5, 7)
            (if (i32.and (i32.eq (local.get $obj) (i32.const 13)) (i32.eq (local.get $op) (i32.const 0)))
              (then
                (i32.store (i32.const 0x0a08) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                (call $send_all (local.get $sock) (i32.const 0x0a00) (i32.const ${batchSetCursor.byteLength}) (i32.const 0) (i32.const 0))
              )
            )

            ;; 5) wl_keyboard(14).enter(op 1): publish selection source and grab popup once
            (if (i32.and (i32.eq (local.get $obj) (i32.const 14)) (i32.eq (local.get $op) (i32.const 1)))
              (then
                (if (i32.eqz (i32.load (i32.const 0x0118)))
                  (then
                    (i32.store (i32.const 0x0118) (i32.const 1))
                    (i32.store (i32.const ${0x0b00 + setSelSerialOff}) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                    (i32.store (i32.const ${0x0b00 + grabSerialOff}) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                    (call $send_all (local.get $sock) (i32.const 0x0b00) (i32.const ${batchSetSelection.byteLength}) (i32.const 0) (i32.const 0))
                  )
                )
              )
            )

            ;; 5a) wl_keyboard(14).modifiers(op 4): store depressed mask at 0x0128
            (if (i32.and (i32.eq (local.get $obj) (i32.const 14)) (i32.eq (local.get $op) (i32.const 4)))
              (then
                (i32.store (i32.const 0x0128) (i32.load (i32.add (i32.const 0x100c) (local.get $off))))
              )
            )

            ;; 5b) wl_data_device(15).selection(op 5): store active wl_data_offer id at 0x012c
            (if (i32.and (i32.eq (local.get $obj) (i32.const 15)) (i32.eq (local.get $op) (i32.const 5)))
              (then
                (i32.store (i32.const 0x012c) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
              )
            )

            ;; 5c) wl_keyboard(14).key(op 3): log KEY_EVDEV_${printsKey} on its press, or CTRL_V_OK + receive offer on Ctrl+V
            (if (i32.and (i32.eq (local.get $obj) (i32.const 14)) (i32.eq (local.get $op) (i32.const 3)))
              (then
                (if (i32.and
                      (i32.eq (i32.load (i32.add (i32.const 0x1010) (local.get $off))) (i32.const ${printsKey}))
                      (i32.eq (i32.load (i32.add (i32.const 0x1014) (local.get $off))) (i32.const 1)))
                  (then (call $write_fd (i32.const 1) (i32.const 0x00e0) (i32.const 13)))
                )
                (if (i32.and
                      (i32.and
                        (i32.eq (i32.load (i32.add (i32.const 0x1010) (local.get $off))) (i32.const 47))
                        (i32.eq (i32.load (i32.add (i32.const 0x1014) (local.get $off))) (i32.const 1)))
                      (i32.ne (i32.and (i32.load (i32.const 0x0128)) (i32.const 4)) (i32.const 0)))
                  (then
                    (call $write_fd (i32.const 1) (i32.const 0x00f0) (i32.const 10))
                    (if (i32.ne (i32.load (i32.const 0x012c)) (i32.const 0))
                      (then
                        (if (i32.eqz (call $pipe2 (i32.const 0x0180) (i32.const 0)))
                          (then
                            (i32.store (i32.const 0x0c80) (i32.load (i32.const 0x012c)))
                            (call $send_all (local.get $sock) (i32.const 0x0c80) (i32.const ${receiveTemplate.byteLength}) (i32.const 0x0184) (i32.const 1))
                            (drop (call $fd_close (i32.load (i32.const 0x0184))))
                            (i32.store (i32.const 0x0120) (i32.const 0x3000))
                            (i32.store (i32.const 0x0124) (i32.const 128))
                            (if (i32.eqz (call $fd_read (i32.load (i32.const 0x0180)) (i32.const 0x0120) (i32.const 1) (i32.const 0x0108)))
                              (then
                                (local.set $str_len (i32.load (i32.const 0x0108)))
                                (call $write_fd (i32.const 1) (i32.const 0x0190) (i32.const 9))
                                (call $write_fd (i32.const 1) (i32.const 0x3000) (local.get $str_len))
                                (call $write_fd (i32.const 1) (i32.const 0x00b0) (i32.const 1))
                              )
                            )
                            (drop (call $fd_close (i32.load (i32.const 0x0180))))
                          )
                        )
                      )
                    )
                  )
                )
              )
            )

            ;; 6) zwp_text_input_v3(16).enter(op 0): enable + cursor_rect + commit, or later
            (if (i32.and (i32.eq (local.get $obj) (i32.const 16)) (i32.eq (local.get $op) (i32.const 0)))
              (then
                ${onTextInputEnter}
              )
            )

            ;; 7) zwp_text_input_v3(16).commit_string(op 3): echo IME_COMMIT text line
            (if (i32.and (i32.eq (local.get $obj) (i32.const 16)) (i32.eq (local.get $op) (i32.const 3)))
              (then
                (local.set $str_len (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                (if (i32.gt_u (local.get $str_len) (i32.const 1))
                  (then
                    (call $write_fd (i32.const 1) (i32.const 0x00a0) (i32.const 11))
                    (call $write_fd (i32.const 1) (i32.add (i32.const 0x100c) (local.get $off)) (i32.sub (local.get $str_len) (i32.const 1)))
                    (call $write_fd (i32.const 1) (i32.const 0x00b0) (i32.const 1))
                  )
                )
              )
            )

            ;; 8) wl_data_source(25).send(op 1): write "GUEST_CLIP_PAYLOAD" to transferred pipe FD and close it
            (if (i32.and (i32.eq (local.get $obj) (i32.const 25)) (i32.eq (local.get $op) (i32.const 1)))
              (then
                (if (i32.lt_u (local.get $fd_idx) (local.get $fd_cnt))
                  (then
                    (local.set $rx_fd (i32.load (i32.add (i32.const 0x0140) (i32.shl (local.get $fd_idx) (i32.const 2)))))
                    (local.set $fd_idx (i32.add (local.get $fd_idx) (i32.const 1)))
                    (call $write_fd (local.get $rx_fd) (i32.const 0x00c0) (i32.const 18))
                    (drop (call $fd_close (local.get $rx_fd)))
                  )
                )
              )
            )

            ;; 9) xdg_popup(24).popup_done(op 1): destroy popup cleanly
            (if (i32.and (i32.eq (local.get $obj) (i32.const 24)) (i32.eq (local.get $op) (i32.const 1)))
              (then
                (if (i32.eqz (i32.load (i32.const 0x011c)))
                  (then
                    (i32.store (i32.const 0x011c) (i32.const 1))
                    (call $send_all (local.get $sock) (i32.const 0x0c00) (i32.const ${batchDestroyPopup.byteLength}) (i32.const 0) (i32.const 0))
                  )
                )
              )
            )

            ;; 10) xdg_toplevel(12).close(op 1): exit cleanly
            (if (i32.and (i32.eq (local.get $obj) (i32.const 12)) (i32.eq (local.get $op) (i32.const 1)))
              (then (br $exit_loop))
            )

            ;; 11) xdg_wm_base(5).ping: answer with its serial
            (if (i32.and (i32.eq (local.get $obj) (i32.const 5)) (i32.eq (local.get $op) (i32.const ${XdgWmBaseEvent.Ping})))
              (then
                (i32.store (i32.const 0x0d08) (i32.load (i32.add (i32.const 0x1008) (local.get $off))))
                (call $send_all (local.get $sock) (i32.const 0x0d00) (i32.const ${batchPong.byteLength}) (i32.const 0) (i32.const 0))
                ${afterPong}
              )
            )

            (local.set $off (i32.add (local.get $off) (local.get $sz)))
            (br $scan_loop)
          )
        )
        (br $recv_loop)
      )
    )

    (drop (call $fd_close (local.get $memfd)))
    (drop (call $fd_close (local.get $sock)))
    (call $proc_exit (i32.const 0))
  )
)
`
  const api = await wabt()
  const parsed = api.parseWat('wayland-interactive.wat', wat)
  const { buffer } = parsed.toBinary({})
  parsed.destroy()
  return new Uint8Array(buffer)
}
