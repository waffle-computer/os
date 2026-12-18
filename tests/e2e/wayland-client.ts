import wabt from 'wabt'
import {
  InterfaceName,
  WlBufferEvent,
  WlCallbackEvent,
  WlCompositorRequest,
  WlDisplayRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  XdgSurfaceRequest,
  XdgToplevelRequest,
} from '../../src/compositor/index'
import {
  bindWaylandGlobal,
  buildShmFrameBatch,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../wayland-helpers'

export function toWatHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => `\\${b.toString(16).padStart(2, '0')}`).join('')
}

export function buildWaylandUnixAddr(): Uint8Array {
  const socketPath = new TextEncoder().encode('/run/user/1000/wayland-0')
  const addrBytes = new Uint8Array(1 + socketPath.byteLength)
  addrBytes[0] = 3 // NET_DOMAIN_UNIX
  addrBytes.set(socketPath, 1)
  return addrBytes
}

/** Answered once the compositor has handled everything the guest sent before it. */
const SYNC_CALLBACK = 31
const SYNC = encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [SYNC_CALLBACK])

const surfaceReq = (surface: number, opcode: number, args: readonly number[] = []) =>
  encodeWaylandReq(surface, InterfaceName.WlSurface, opcode, args)

/** Commits the red centre patch of the toplevel. */
const PATCH_COMMIT = concatWaylandBytes([
  surfaceReq(10, WlSurfaceRequest.Attach, [21, 0, 0]),
  surfaceReq(10, WlSurfaceRequest.DamageBuffer, [16, 16, 32, 32]),
  surfaceReq(10, WlSurfaceRequest.Commit),
])

/** When the guest sends its subsurface unmap, relative to the commit that shows the subsurface. */
export const UnmapTiming = {
  /** In the same socket write as the commit. */
  SameWrite: 'same-write',
  /** In the next socket write, while the compositor may still read the commit's pixels. */
  NextWrite: 'next-write',
  /** Once the compositor has read the commit and presents it. */
  OnRelease: 'on-release',
} as const

export type UnmapTimingValue = (typeof UnmapTiming)[keyof typeof UnmapTiming]

interface ShmGuestScript {
  readonly title: string
  /** Sent once the red patch is painted. */
  readonly patch: Uint8Array
  /** Sent next, or once the compositor releases `releasedBuffer`. */
  readonly followUp?: { readonly batch: Uint8Array; readonly releasedBuffer: number | null }
  /**
   * Exits once the compositor has handled its last message, instead of waiting for
   * `xdg_toplevel.close`. The compositor drops what a client that is already gone sent last.
   */
  readonly exits?: boolean
}

/**
 * Assemble a real Wasm Wayland SHM client guest (no mocks, real AF_UNIX + memfd + SCM_RIGHTS)
 * that connects to `/run/user/1000/wayland-0`, maps a 64x64 blue toplevel, waits for the
 * compositor's rAF `wl_callback.done`, paints a red 32x32 center damage patch, then waits
 * for `xdg_toplevel.close` and exits cleanly.
 */
export function buildWaylandShmGuestWasm(): Promise<Uint8Array> {
  return assembleShmGuest({ title: 'waffle-wat-shm', patch: PATCH_COMMIT })
}

const SUBCOMPOSITOR = 6
const BIND_SUBCOMPOSITOR = bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, SUBCOMPOSITOR)

interface GuestSubsurface {
  readonly surface: number
  readonly subsurface: number
  readonly parent: number
  readonly buffer: number
  readonly size: number
  /** Where it goes in its parent, the top left corner when absent. */
  readonly position?: readonly [number, number]
  readonly belowParent?: boolean
}

const subsurfaceReq = (id: number, opcode: number, args: readonly number[] = []) =>
  encodeWaylandReq(id, InterfaceName.WlSubsurface, opcode, args)

/** Creates a synchronized subsurface. Its first frame shows with its parent's next commit. */
function createSubsurface(sub: GuestSubsurface): Uint8Array {
  const { surface, subsurface, parent, buffer, size } = sub
  const below = subsurfaceReq(subsurface, WlSubsurfaceRequest.PlaceBelow, [parent])
  return concatWaylandBytes([
    encodeWaylandReq(3, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [surface]),
    encodeWaylandReq(
      SUBCOMPOSITOR,
      InterfaceName.WlSubcompositor,
      WlSubcompositorRequest.GetSubsurface,
      [subsurface, surface, parent],
    ),
    subsurfaceReq(subsurface, WlSubsurfaceRequest.SetPosition, sub.position ?? [0, 0]),
    sub.belowParent ? below : new Uint8Array(),
    encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      buffer,
      0,
      size,
      size,
      64 * 4,
      WlShmFormat.Xrgb8888,
    ]),
    surfaceReq(surface, WlSurfaceRequest.Attach, [buffer, 0, 0]),
    surfaceReq(surface, WlSurfaceRequest.Commit),
  ])
}

/**
 * The same guest, but its red patch is one commit with a new synchronized subsurface, which it
 * then unmaps at `timing`. It never draws again.
 */
export function buildSubsurfaceUnmapGuestWasm(timing: UnmapTimingValue): Promise<Uint8Array> {
  const child = { surface: 13, subsurface: 14, parent: 10, buffer: 23, size: 16 }
  const patch = concatWaylandBytes([BIND_SUBCOMPOSITOR, createSubsurface(child), PATCH_COMMIT])
  const unmap = concatWaylandBytes([
    subsurfaceReq(child.subsurface, WlSubsurfaceRequest.SetDesync),
    surfaceReq(child.surface, WlSurfaceRequest.Attach, [0, 0, 0]),
    surfaceReq(child.surface, WlSurfaceRequest.Commit),
  ])
  const title = 'waffle-wat-subsurface'
  if (timing === UnmapTiming.SameWrite) {
    return assembleShmGuest({ title, patch: concatWaylandBytes([patch, unmap]) })
  }
  const releasedBuffer = timing === UnmapTiming.OnRelease ? child.buffer : null
  return assembleShmGuest({ title, patch, followUp: { batch: unmap, releasedBuffer } })
}

/**
 * The same guest, but its red patch is one commit with a subsurface and, below that and hidden
 * by it, a subsurface of the subsurface.
 */
export function buildNestedSubsurfaceGuestWasm(): Promise<Uint8Array> {
  const child = { surface: 13, subsurface: 14, parent: 10, buffer: 23, size: 24 }
  const grandchild = { surface: 15, subsurface: 16, parent: 13, buffer: 24, size: 12 }
  return assembleShmGuest({
    title: 'waffle-wat-nested',
    patch: concatWaylandBytes([
      BIND_SUBCOMPOSITOR,
      createSubsurface({ ...child, position: [32, 8] }),
      createSubsurface({ ...grandchild, position: [4, 4], belowParent: true }),
      surfaceReq(child.surface, WlSurfaceRequest.Commit),
      PATCH_COMMIT,
    ]),
  })
}

/**
 * The same guest, but its red patch is one commit with a new subsurface at `x`, `y`, which it
 * hides and draws again while the compositor presents that commit. The window commits no more.
 */
export function buildSubsurfaceReshowGuestWasm(x: number, y: number): Promise<Uint8Array> {
  const child = { surface: 13, subsurface: 14, parent: 10, buffer: 23, size: 16 }
  const commitChild = (buffer: number) =>
    concatWaylandBytes([
      surfaceReq(child.surface, WlSurfaceRequest.Attach, [buffer, 0, 0]),
      surfaceReq(child.surface, WlSurfaceRequest.Commit),
    ])
  return assembleShmGuest({
    title: 'waffle-wat-reshow',
    patch: concatWaylandBytes([
      BIND_SUBCOMPOSITOR,
      createSubsurface({ ...child, position: [x, y] }),
      PATCH_COMMIT,
    ]),
    followUp: {
      releasedBuffer: child.buffer,
      batch: concatWaylandBytes([
        subsurfaceReq(child.subsurface, WlSubsurfaceRequest.SetDesync),
        commitChild(0),
        commitChild(child.buffer),
      ]),
    },
  })
}

/** Draws its window and a subsurface in one commit, then destroys the window and exits. */
export function buildCloseMidRevisionGuestWasm(): Promise<Uint8Array> {
  const child = { surface: 13, subsurface: 14, parent: 10, buffer: 23, size: 16 }
  return assembleShmGuest({
    title: 'waffle-wat-close',
    patch: concatWaylandBytes([BIND_SUBCOMPOSITOR, createSubsurface(child), PATCH_COMMIT]),
    followUp: {
      releasedBuffer: child.buffer,
      batch: concatWaylandBytes([
        encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.Destroy),
        encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.Destroy),
        surfaceReq(10, WlSurfaceRequest.Destroy),
      ]),
    },
    exits: true,
  })
}

async function assembleShmGuest(script: ShmGuestScript): Promise<Uint8Array> {
  const addrBytes = buildWaylandUnixAddr()

  const batch1 = buildToplevelSetupBatch(script.title)

  const createPoolMsg = encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [
    20,
    0,
    64 * 64 * 4,
  ])

  // Serial at offset 8 inside ackConfigureMsg is patched at runtime from xdg_surface.configure.
  const batch2 = buildShmFrameBatch(0, 64, [0, 0, 64, 64])

  const batch3 = script.patch
  const batch4 = concatWaylandBytes([
    script.followUp?.batch ?? new Uint8Array(),
    script.exits ? SYNC : new Uint8Array(),
  ])
  const releasedBuffer = script.followUp?.releasedBuffer ?? null
  const awaitRelease =
    releasedBuffer === null
      ? ''
      : `(drop (call $wait_event (local.get $sock)
      (i32.const ${releasedBuffer}) (i32.const ${WlBufferEvent.Release})))`
  const waitForEnd = script.exits
    ? `
    (drop (call $wait_event (local.get $sock)
      (i32.const ${SYNC_CALLBACK}) (i32.const ${WlCallbackEvent.Done})))`
    : `
    ;; Wait for xdg_toplevel(12).close(1)
    (drop (call $wait_event (local.get $sock) (i32.const 12) (i32.const 1)))`
  const sendFollowUp = batch4.byteLength
    ? `
    ${awaitRelease}
    (call $send_all (local.get $sock) (i32.const 0x0c00) (i32.const ${batch4.byteLength}) (i32.const 0) (i32.const 0))`
    : ''

  const wat = `
(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "memfd_create" (func $memfd_create (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))

  (memory (export "memory") 2)

  ;; 0x0000: AF_UNIX wire addr
  (data (i32.const 0x0000) "${toWatHex(addrBytes)}")
  ;; 0x0080: memfd name "wlshm"
  (data (i32.const 0x0080) "wlshm")
  ;; 0x0200: batch1 (${batch1.byteLength} bytes)
  (data (i32.const 0x0200) "${toWatHex(batch1)}")
  ;; 0x0600: create_pool (${createPoolMsg.byteLength} bytes)
  (data (i32.const 0x0600) "${toWatHex(createPoolMsg)}")
  ;; 0x0700: batch2 (${batch2.byteLength} bytes)
  (data (i32.const 0x0700) "${toWatHex(batch2)}")
  ;; 0x0900: batch3 (${batch3.byteLength} bytes)
  (data (i32.const 0x0900) "${toWatHex(batch3)}")
  ;; 0x0c00: batch4 (${batch4.byteLength} bytes)
  (data (i32.const 0x0c00) "${toWatHex(batch4)}")

  ;; Scratch:
  ;; 0x0100: sockFd, 0x0104: memfd, 0x0108: outLen, 0x010c: outFlags, 0x0110: outCount
  ;; 0x0120: iovec { ptr, len }
  ;; 0x1000..0x2fff: recv buffer (8192 bytes)
  ;; 0x4000..0x7fff: 64x64 BGRA pixel buffer (16384 bytes)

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
              (i32.const 0)
              (i32.const 0)
              (i32.const 0)
              (local.get $fds_ptr)
              (local.get $fd_count)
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

  ;; Wait for a specific Wayland event (target_obj, target_op), returning first u32 payload word (or 0 on EOF)
  (func $wait_event (param $fd i32) (param $target_obj i32) (param $target_op i32) (result i32)
    (local $n i32)
    (local $off i32)
    (local $obj i32)
    (local $word i32)
    (local $op i32)
    (local $sz i32)
    (block $eof
      (loop $recv_loop
        (if (call $recvmsg
              (local.get $fd)
              (i32.const 0x1000)
              (i32.const 4096)
              (i32.const 0)
              (i32.const 0)
              (i32.const 0)
              (i32.const 0)
              (i32.const 0)
              (i32.const 0x0108)
              (i32.const 0x010c)
              (i32.const 0x0110))
          (then (br $eof))
        )
        (local.set $n (i32.load (i32.const 0x0108)))
        (br_if $eof (i32.eqz (local.get $n)))
        (local.set $off (i32.const 0))
        (block $chunk_done
          (loop $parse
            (br_if $chunk_done (i32.gt_u (i32.add (local.get $off) (i32.const 8)) (local.get $n)))
            (local.set $obj (i32.load (i32.add (i32.const 0x1000) (local.get $off))))
            (local.set $word (i32.load (i32.add (i32.const 0x1004) (local.get $off))))
            (local.set $op (i32.and (local.get $word) (i32.const 0xffff)))
            (local.set $sz (i32.shr_u (local.get $word) (i32.const 16)))
            (br_if $chunk_done (i32.lt_u (local.get $sz) (i32.const 8)))
            (if (i32.and
                  (i32.eq (local.get $obj) (local.get $target_obj))
                  (i32.eq (local.get $op) (local.get $target_op)))
              (then
                (if (i32.ge_u (local.get $sz) (i32.const 12))
                  (then (return (i32.load (i32.add (i32.const 0x1008) (local.get $off)))))
                )
                (return (i32.const 1))
              )
            )
            (local.set $off (i32.add (local.get $off) (local.get $sz)))
            (br $parse)
          )
        )
        (br $recv_loop)
      )
    )
    (i32.const 0)
  )

  (func $fill_rect (param $x0 i32) (param $y0 i32) (param $w i32) (param $h i32) (param $bgra i32)
    (local $y i32)
    (local $x i32)
    (local $addr i32)
    (local.set $y (local.get $y0))
    (block $ydone
      (loop $yloop
        (br_if $ydone (i32.ge_u (local.get $y) (i32.add (local.get $y0) (local.get $h))))
        (local.set $x (local.get $x0))
        (block $xdone
          (loop $xloop
            (br_if $xdone (i32.ge_u (local.get $x) (i32.add (local.get $x0) (local.get $w))))
            (local.set $addr
              (i32.add
                (i32.const 0x4000)
                (i32.mul (i32.add (i32.mul (local.get $y) (i32.const 64)) (local.get $x)) (i32.const 4))))
            (i32.store (local.get $addr) (local.get $bgra))
            (local.set $x (i32.add (local.get $x) (i32.const 1)))
            (br $xloop)
          )
        )
        (local.set $y (i32.add (local.get $y) (i32.const 1)))
        (br $yloop)
      )
    )
  )

  (func $flush_pixels (param $fd i32)
    (i32.store (i32.const 0x0120) (i32.const 0x4000))
    (i32.store (i32.const 0x0124) (i32.const 16384))
    (if (call $fd_pwrite (local.get $fd) (i32.const 0x0120) (i32.const 1) (i64.const 0) (i32.const 0x0108))
      (then (call $proc_exit (i32.const 12)))
    )
  )

  (func (export "_start")
    (local $sock i32)
    (local $memfd i32)
    (local $serial i32)
    (if (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 0x0100))
      (then (call $proc_exit (i32.const 1)))
    )
    (local.set $sock (i32.load (i32.const 0x0100)))
    (if (call $connect (local.get $sock) (i32.const 0x0000) (i32.const ${addrBytes.byteLength}))
      (then (call $proc_exit (i32.const 2)))
    )
    (if (call $memfd_create (i32.const 0x0080) (i32.const 5) (i32.const 0) (i32.const 0x0104))
      (then (call $proc_exit (i32.const 3)))
    )
    (local.set $memfd (i32.load (i32.const 0x0104)))

    ;; Frame 1: solid blue BGRA = [0xff, 0x20, 0x10, 0xff] => LE u32 0xff1020ff
    (call $fill_rect (i32.const 0) (i32.const 0) (i32.const 64) (i32.const 64) (i32.const 0xff1020ff))
    (call $flush_pixels (local.get $memfd))

    ;; Initial setup + empty commit
    (call $send_all (local.get $sock) (i32.const 0x0200) (i32.const ${batch1.byteLength}) (i32.const 0) (i32.const 0))

    ;; Wait for xdg_surface(11).configure(0)
    (local.set $serial (call $wait_event (local.get $sock) (i32.const 11) (i32.const 0)))
    (i32.store (i32.const 0x0708) (local.get $serial))

    ;; Transfer memfd via SCM_RIGHTS in wl_shm.create_pool
    (call $send_all (local.get $sock) (i32.const 0x0600) (i32.const ${createPoolMsg.byteLength}) (i32.const 0x0104) (i32.const 1))

    ;; Ack configure + create_buffer + attach + full damage + frame(30) + commit
    (call $send_all (local.get $sock) (i32.const 0x0700) (i32.const ${batch2.byteLength}) (i32.const 0) (i32.const 0))

    ;; Wait for wl_callback(30).done(0)
    (drop (call $wait_event (local.get $sock) (i32.const 30) (i32.const 0)))

    ;; Frame 2: paint red center patch (16..48, 16..48) BGRA = [0x10, 0x20, 0xff, 0xff] => LE u32 0xffff2010
    (call $fill_rect (i32.const 16) (i32.const 16) (i32.const 32) (i32.const 32) (i32.const 0xffff2010))
    (call $flush_pixels (local.get $memfd))
    (call $send_all (local.get $sock) (i32.const 0x0900) (i32.const ${batch3.byteLength}) (i32.const 0) (i32.const 0))
${sendFollowUp}
${waitForEnd}

    (drop (call $fd_close (local.get $memfd)))
    (drop (call $fd_close (local.get $sock)))
    (call $proc_exit (i32.const 0))
  )
)
`
  const module = (await wabt()).parseWat('wayland-client.wat', wat)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}

/** Assemble a hostile Wasm guest that sends a malformed Wayland header and expects clean disconnect. */
export async function buildMalformedWaylandGuestWasm(): Promise<Uint8Array> {
  const socketPath = new TextEncoder().encode('/run/user/1000/wayland-0')
  const addrBytes = new Uint8Array(1 + socketPath.byteLength)
  addrBytes[0] = 3
  addrBytes.set(socketPath, 1)

  const wat = `
(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))

  (memory (export "memory") 1)
  (data (i32.const 0x0000) "${toWatHex(addrBytes)}")
  ;; Malformed Wayland header: objectId=999, opcode=99, size=3 (invalid < 8)
  (data (i32.const 0x0080) "\\e7\\03\\00\\00\\63\\00\\03\\00")

  (func (export "_start")
    (local $sock i32)
    (if (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 0x0100))
      (then (call $proc_exit (i32.const 1)))
    )
    (local.set $sock (i32.load (i32.const 0x0100)))
    (if (call $connect (local.get $sock) (i32.const 0x0000) (i32.const ${addrBytes.byteLength}))
      (then (call $proc_exit (i32.const 2)))
    )
    (drop (call $sendmsg (local.get $sock) (i32.const 0x0080) (i32.const 8)
      (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0x0108)))
    ;; Read error/EOF
    (drop (call $recvmsg (local.get $sock) (i32.const 0x0200) (i32.const 256)
      (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0)
      (i32.const 0x0108) (i32.const 0x010c) (i32.const 0x0110)))
    (drop (call $fd_close (local.get $sock)))
    (call $proc_exit (i32.const 0))
  )
)
`
  const module = (await wabt()).parseWat('wayland-malformed.wat', wat)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}
