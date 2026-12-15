import wabt from 'wabt'
import {
  InterfaceName as I,
  WaffleWebgpuManagerV1Request as Manager,
  WaffleWebgpuSurfaceV1Request as Gpu,
  WaffleWebgpuSurfaceV1RevokeReason as Reason,
  WlSurfaceRequest as Surface,
  XdgSurfaceRequest,
} from '../../src/compositor'
import {
  bindWaylandGlobal,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../wayland-helpers'
import { execWithSocket, inheritedShmFrame, INHERITED_FD } from './gpu-exec'
import { buildWaylandUnixAddr, toWatHex } from './wayland-client'

// Little-endian runtime_gpu commands. Each record has an opcode and its padded byte length.
// The guest patches SurfaceSourceWaffle from bound and redeem_ticket from the present completion.
function record(opcode: number, ...words: number[]): number[] {
  if (words.length % 2) words.push(0)
  return [opcode, 8 + words.length * 4].concat(words)
}
function clearPass(
  passId: number,
  viewId: number,
  cmdId: number,
  green: number,
  blue: number,
): number[] {
  // Clear a BGRA8 attachment to an opaque color. The four clear components are doubles.
  return record(
    12,
    passId,
    1,
    0,
    0,
    1,
    0,
    viewId,
    1,
    0xffffffff,
    0,
    0,
    2,
    1,
    0, // align the clear color to eight bytes
    0,
    0,
    0,
    green,
    0,
    blue,
    0,
    0x3ff00000,
    0,
    0,
    0,
    0,
  ).concat(record(15), record(16, cmdId, 1, 0))
}

function presentFrame(
  ids: {
    readonly texture: number
    readonly view: number
    readonly encoder: number
    readonly pass: number
    readonly cmd: number
    readonly presentToken: number
  },
  green: number,
  blue: number,
): number[] {
  const pass = clearPass(ids.pass, ids.view, ids.cmd, green, blue)
  return record(10, ids.view, 1, ids.texture, 1, 0).concat(
    record(11, ids.encoder, 1, 3, 1, 0),
    record(4097, ids.encoder, 1, pass.length * 4, ...pass),
    record(17, 5, 1, 1, ids.cmd, 1),
    record(6, ids.presentToken, 0, 4, 1),
  )
}

function gpuStream(width: number, height: number) {
  const adapter = record(1, 2, 1, 1, 0, 1, 1, 0)
  const device = record(2, 3, 1, 2, 0, 2, 1, 1, 0, 0, 0, 0, 0, 0)
  const acquire = record(3, 4, 1, 1, 1, 1, 4096, 0, 0).concat(
    record(4, 4, 1, 0, 3, 1, 27, 16, 0, width, height, 0, 1, 1),
    record(7, 5, 1, 3, 1),
    record(5, 8, 1, 3, 0, 4, 1),
  )
  const present = presentFrame(
    { texture: 8, view: 9, encoder: 10, pass: 11, cmd: 12, presentToken: 4 },
    0x3ff00000,
    0,
  )
  const acquire2 = record(5, 18, 1, 5, 0, 4, 1)
  const present2 = presentFrame(
    { texture: 18, view: 19, encoder: 20, pass: 21, cmd: 22, presentToken: 6 },
    0,
    0x3ff00000,
  )
  return [adapter, device, acquire, present, acquire2, present2].map(
    (words) => new Uint8Array(new Uint32Array(words).buffer),
  )
}

/** Chromium flags for SwiftShader's software WebGPU adapter, which also serves Workers. */
export const SOFTWARE_WEBGPU_ARGS = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--use-angle=swiftshader',
  '--disable-vulkan-surface',
]

export const Guest = {
  Standalone: 'standalone',
  Registry: 'registry',
  Exec: 'exec',
  Successor: 'successor',
  HiDpi: 'hidpi',
} as const

const HIDPI_BUFFER_WIDTH = 400
const HIDPI_BUFFER_HEIGHT = 320
const HIDPI_BUFFER_SCALE = 2
const DEFAULT_BUFFER_SIZE = 64

type GuestKind = (typeof Guest)[keyof typeof Guest]

function commitBatch(
  bufferId: number,
  callbackId: number,
  width: number,
  height: number,
  bufferScale?: number,
): Uint8Array {
  const parts: Uint8Array[] = [
    encodeWaylandReq(16, I.WaffleWebgpuSurfaceV1, Gpu.RedeemTicket, [
      bufferId,
      0,
      0,
      width,
      height,
    ]),
  ]
  if (bufferScale !== undefined) {
    parts.push(encodeWaylandReq(10, I.WlSurface, Surface.SetBufferScale, [bufferScale]))
  }
  parts.push(
    encodeWaylandReq(10, I.WlSurface, Surface.Attach, [bufferId, 0, 0]),
    encodeWaylandReq(10, I.WlSurface, Surface.DamageBuffer, [0, 0, width, height]),
    encodeWaylandReq(10, I.WlSurface, Surface.Frame, [callbackId]),
    encodeWaylandReq(10, I.WlSurface, Surface.Commit),
  )
  return concatWaylandBytes(parts)
}

export async function gpuGuest(kind: GuestKind = Guest.Standalone): Promise<Uint8Array> {
  const hiDpi = kind === Guest.HiDpi
  const width = hiDpi ? HIDPI_BUFFER_WIDTH : DEFAULT_BUFFER_SIZE
  const height = hiDpi ? HIDPI_BUFFER_HEIGHT : DEFAULT_BUFFER_SIZE
  const address = buildWaylandUnixAddr()
  const setup = buildToplevelSetupBatch('GPU test')
  const bind = concatWaylandBytes([
    encodeWaylandReq(11, I.XdgSurface, XdgSurfaceRequest.AckConfigure, [0]),
    bindWaylandGlobal(12, I.WaffleWebgpuManagerV1, 1, 15),
    encodeWaylandReq(15, I.WaffleWebgpuManagerV1, Manager.GetSurface, [16, 10]),
  ])
  const commit = commitBatch(21, 30, width, height, hiDpi ? HIDPI_BUFFER_SCALE : undefined)
  const destroy = encodeWaylandReq(16, I.WaffleWebgpuSurfaceV1, Gpu.Destroy)
  const commands = gpuStream(width, height)
  const ack2 = encodeWaylandReq(11, I.XdgSurface, XdgSurfaceRequest.AckConfigure, [0])
  const commit2 = commitBatch(22, 31, width, height)
  const data = [address, setup, bind, commit, destroy].concat(commands.slice(0, 4))
  const extraData = hiDpi
    ? [
        { offset: 10240, bytes: ack2 },
        { offset: 11264, bytes: commit2 },
        { offset: 12288, bytes: commands[4]! },
        { offset: 13312, bytes: commands[5]! },
      ]
    : []
  const wat = `
(module
 (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
 (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
 (import "runtime_net" "sendmsg" (func $send (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
 (import "runtime_net" "recvmsg" (func $recv (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
 ${imports(kind)}
 (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
 (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
 (memory (export "memory") 2)
 (global $fd (mut i32) (i32.const 0))
 (global $gpu (mut i32) (i32.const 0))
 (global $advertised (mut i32) (i32.const 0))
 ${data.map((bytes, i) => `(data (i32.const ${1024 * i}) "${toWatHex(bytes)}")`).join('\n')}
 ${extraData.map(({ offset, bytes }) => `(data (i32.const ${offset}) "${toWatHex(bytes)}")`).join('\n')}
 (data (i32.const 9500) "no-global\\0a")
 (data (i32.const 9520) "no-device\\0a")
 (data (i32.const 9540) "published\\0a")
 (data (i32.const 9560) "gpu-ended\\0a")
 (data (i32.const 9580) "frame2-ok\\0a")
 (func $report (param $ptr i32)
   (i32.store (i32.const 100) (local.get $ptr))
   (i32.store (i32.const 104) (i32.const 10))
   (drop (call $write (i32.const 1) (i32.const 100) (i32.const 1) (i32.const 108))))
 (func $check (param $result i32)
   (if (local.get $result) (then (call $exit (i32.const 90)))))
 (func $sendAll (param $p i32) (param $len i32) (local $n i32)
   (loop $more
     (call $check (call $send (global.get $fd) (local.get $p) (local.get $len)
       (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 112)))
     (local.set $n (i32.load (i32.const 112)))
     (call $check (i32.eqz (local.get $n)))
     (local.set $p (i32.add (local.get $p) (local.get $n)))
     (local.set $len (i32.sub (local.get $len) (local.get $n)))
     (br_if $more (local.get $len))))
 (func $read (param $p i32) (param $len i32) (local $n i32)
   (loop $more
     (call $check (call $recv (global.get $fd) (local.get $p) (local.get $len)
       (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0)
       (i32.const 112) (i32.const 116) (i32.const 120)))
     (local.set $n (i32.load (i32.const 112)))
     (call $check (i32.eqz (local.get $n)))
     (local.set $p (i32.add (local.get $p) (local.get $n)))
     (local.set $len (i32.sub (local.get $len) (local.get $n)))
     (br_if $more (local.get $len))))
 (func $event (param $id i32) (param $op i32) (local $len i32) (local $object i32)
   (loop $next
     (call $read (i32.const 128) (i32.const 8))
     (local.set $object (i32.load (i32.const 128)))
     (local.set $len (i32.sub (i32.load16_u (i32.const 134)) (i32.const 8)))
     (if (local.get $len) (then (call $read (i32.const 136) (local.get $len))))
     (if (i32.and (i32.eq (local.get $object) (i32.const 2)) (i32.eq (i32.load (i32.const 136)) (i32.const 12)))
       (then (global.set $advertised (i32.const 1))))
     (if (i32.eq (local.get $object) (i32.const 16))
       (then (call $check (i32.ne (i32.load16_u (i32.const 132)) (local.get $op)))))
     (br_if $next (i32.ne (local.get $object) (local.get $id)))
     (br_if $next (i32.ne (i32.load16_u (i32.const 132)) (local.get $op)))))
 (func $connectSocket
   (call $check (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 96)))
   (global.set $fd (i32.load (i32.const 96)))
   (call $check (call $connect (global.get $fd) (i32.const 0) (i32.const ${address.length}))))
 (func $expectRevoked
   (call $event (i32.const 16) (i32.const 1))
   (call $check (i32.ne (i32.load (i32.const 136)) (i32.const ${Reason.GrantRevoked}))))
 ${entryPoint(kind, setup.length, bind.length, commit.length, destroy.length, commands, ack2.length, commit2.length)}
 )
`
  const module = (await wabt()).parseWat('gpu-guest.wat', wat)
  try {
    module.validate()
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}

function entryPoint(
  kind: GuestKind,
  setupLength: number,
  bindLength: number,
  commitLength: number,
  destroyLength: number,
  commands: readonly Uint8Array[],
  ack2Length: number,
  commit2Length: number,
) {
  if (kind === Guest.Exec) return execWithSocket()
  if (kind === Guest.Registry)
    return `
 (func (export "_start")
   (call $connectSocket)
   (call $sendAll (i32.const 1024) (i32.const ${setupLength}))
   (call $event (i32.const 11) (i32.const 0))
   (call $check (global.get $advertised))
   (call $report (i32.const 9500)))`
  const inherited = kind === Guest.Successor
  const hiDpi = kind === Guest.HiDpi
  return `
 ${inherited ? inheritedShmFrame() : ''}
 (func $reply (param $kind i32)
   (call $check (call $completions (global.get $gpu) (i32.const 16384) (i32.const 8192) (i64.const -1) (i32.const 124)))
   (if (i32.ne (i32.load (i32.const 16384)) (local.get $kind))
     (then (call $exit (i32.add (local.get $kind) (i32.const 50)))))
   ;; An unavailable adapter carries both an errno and a typed unavailable status.
   (if (i32.and (i32.eq (local.get $kind) (i32.const 1))
                (i32.eq (i32.load (i32.const 16400)) (i32.const 3))) (then (return)))
   (call $check (i32.load (i32.const 16396))))
 (func $submit (param $ptr i32) (param $len i32) (param $replyKind i32)
   (call $check (call $append (global.get $gpu) (local.get $ptr) (local.get $len)))
   (call $reply (local.get $replyKind)))
 (func (export "_start")
   ${inherited ? `(global.set $fd (i32.const ${INHERITED_FD}))` : '(call $connectSocket)'}
   (call $sendAll (i32.const 1024) (i32.const ${setupLength}))
   (call $event (i32.const 11) (i32.const 0))
   (i32.store (i32.const 2056) (i32.load (i32.const 136)))
   (if (i32.eqz (global.get $advertised)) (then (call $report (i32.const 9500)) (return)))
   (call $check (call $open (i32.const 0) (i32.const 92)))
   (global.set $gpu (i32.load (i32.const 92)))
   (call $submit (i32.const 5120) (i32.const ${commands[0]!.length}) (i32.const 1))
   (if (i32.eq (i32.load (i32.const 16400)) (i32.const 3))
      (then (call $report (i32.const 9520)) (call $check (call $close (global.get $gpu))) (return)))
   (call $submit (i32.const 6144) (i32.const ${commands[1]!.length}) (i32.const 2))
   (call $sendAll (i32.const 2048) (i32.const ${bindLength}))
   ${
     inherited
       ? `
   (call $expectRevoked)
   (call $shm)
   (call $connectSocket)
   (call $sendAll (i32.const 1024) (i32.const ${setupLength}))
   (call $event (i32.const 11) (i32.const 0))
   (i32.store (i32.const 2056) (i32.load (i32.const 136)))
   (call $sendAll (i32.const 2048) (i32.const ${bindLength}))`
       : ''
   }
   (call $event (i32.const 16) (i32.const 0))
   (i32.store (i32.const 7200) (i32.load (i32.const 136)))
   (i32.store (i32.const 3088) (i32.load (i32.const 140)))
   ${hiDpi ? '(i32.store (i32.const 11280) (i32.load (i32.const 140)))' : ''}
   (call $submit (i32.const 7168) (i32.const ${commands[2]!.length}) (i32.const 3))
   (call $submit (i32.const 8192) (i32.const ${commands[3]!.length}) (i32.const 4))
   (i32.store (i32.const 3084) (i32.load (i32.const 16404)))
   (call $sendAll (i32.const 3072) (i32.const ${commitLength}))
   (call $event (i32.const 21) (i32.const 0))
   (call $event (i32.const 30) (i32.const 0))
   (call $reply (i32.const 9))
   (call $report (i32.const 9540))
   ${
     hiDpi
       ? `
   (call $event (i32.const 11) (i32.const 0))
   (i32.store (i32.const 10248) (i32.load (i32.const 136)))
   (call $sendAll (i32.const 10240) (i32.const ${ack2Length}))
   (call $submit (i32.const 12288) (i32.const ${commands[4]!.length}) (i32.const 3))
   (call $submit (i32.const 13312) (i32.const ${commands[5]!.length}) (i32.const 4))
   (i32.store (i32.const 11276) (i32.load (i32.const 16404)))
   (call $sendAll (i32.const 11264) (i32.const ${commit2Length}))
   (call $event (i32.const 22) (i32.const 0))
   (call $event (i32.const 31) (i32.const 0))
   (call $reply (i32.const 9))
   (call $report (i32.const 9580))`
       : ''
   }
   (call $event (i32.const 12) (i32.const 1))
   ${
     inherited
       ? `
   (call $check (call $close (global.get $gpu)))
   (call $expectRevoked)`
       : `
   (call $sendAll (i32.const 4096) (i32.const ${destroyLength}))
   (call $reply (i32.const 11))
   (call $check (call $close (global.get $gpu)))`
   }
   (call $report (i32.const 9560)))`
}

function imports(kind: GuestKind) {
  if (kind === Guest.Registry) return ''
  // Importing GPU functions grants eligibility before open. The predecessor never calls them.
  if (kind === Guest.Exec)
    return `
    (import "runtime_proc" "fd_dup" (func $dup (param i32 i32 i32) (result i32)))
    (import "runtime_gpu" "open" (func $open (param i32 i32) (result i32)))
    (import "runtime_gpu" "completions" (func (param i32 i32 i32 i64 i32) (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "runtime_fs" "cwd_route" (func (result i32)))
`
  return `
 (import "runtime_fs" "memfd_create" (func $memfd (param i32 i32 i32 i32) (result i32)))
 (import "runtime_gpu" "open" (func $open (param i32 i32) (result i32)))
 (import "runtime_gpu" "append" (func $append (param i32 i32 i32) (result i32)))
 (import "runtime_gpu" "completions" (func $completions (param i32 i32 i32 i64 i32) (result i32)))
 (import "runtime_gpu" "close" (func $close (param i32) (result i32)))
`
}
