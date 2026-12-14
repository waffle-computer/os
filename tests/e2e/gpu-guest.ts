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
function gpuStream() {
  const adapter = record(1, 2, 1, 1, 0, 1, 1, 0)
  const device = record(2, 3, 1, 2, 0, 2, 1, 1, 0, 0, 0, 0, 0, 0)
  const acquire = record(3, 4, 1, 1, 1, 1, 4096, 0, 0).concat(
    record(4, 4, 1, 0, 3, 1, 27, 16, 0, 64, 64, 0, 1, 1),
    record(7, 5, 1, 3, 1),
    record(5, 8, 1, 3, 0, 4, 1),
  )
  // Clear a BGRA8 attachment to opaque green. The four clear components are doubles.
  const pass = record(
    12,
    11,
    1,
    0,
    0,
    1,
    0,
    9,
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
    0x3ff00000,
    0,
    0,
    0,
    0x3ff00000,
    0,
    0,
    0,
    0,
  ).concat(record(15), record(16, 12, 1, 0))
  const present = record(10, 9, 1, 8, 1, 0).concat(
    record(11, 10, 1, 3, 1, 0),
    record(4097, 10, 1, pass.length * 4, ...pass),
    record(17, 5, 1, 1, 12, 1),
    record(6, 4, 0, 4, 1),
  )
  return [adapter, device, acquire, present].map(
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
} as const

type GuestKind = (typeof Guest)[keyof typeof Guest]

export async function gpuGuest(kind: GuestKind = Guest.Standalone): Promise<Uint8Array> {
  const address = buildWaylandUnixAddr()
  const setup = buildToplevelSetupBatch('GPU test')
  const bind = concatWaylandBytes([
    encodeWaylandReq(11, I.XdgSurface, XdgSurfaceRequest.AckConfigure, [0]),
    bindWaylandGlobal(12, I.WaffleWebgpuManagerV1, 1, 15),
    encodeWaylandReq(15, I.WaffleWebgpuManagerV1, Manager.GetSurface, [16, 10]),
  ])
  const commit = concatWaylandBytes([
    encodeWaylandReq(16, I.WaffleWebgpuSurfaceV1, Gpu.RedeemTicket, [21, 0, 0, 64, 64]),
    encodeWaylandReq(10, I.WlSurface, Surface.Attach, [21, 0, 0]),
    encodeWaylandReq(10, I.WlSurface, Surface.DamageBuffer, [0, 0, 64, 64]),
    encodeWaylandReq(10, I.WlSurface, Surface.Frame, [30]),
    encodeWaylandReq(10, I.WlSurface, Surface.Commit),
  ])
  const destroy = encodeWaylandReq(16, I.WaffleWebgpuSurfaceV1, Gpu.Destroy)
  const commands = gpuStream()
  const data = [address, setup, bind, commit, destroy].concat(commands)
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
 (data (i32.const 9500) "no-global\\0a")
 (data (i32.const 9520) "no-device\\0a")
 (data (i32.const 9540) "published\\0a")
 (data (i32.const 9560) "gpu-ended\\0a")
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
 ${entryPoint(kind, setup.length, bind.length, commit.length, destroy.length, commands)}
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
   (call $submit (i32.const 7168) (i32.const ${commands[2]!.length}) (i32.const 3))
   (call $submit (i32.const 8192) (i32.const ${commands[3]!.length}) (i32.const 4))
   (i32.store (i32.const 3084) (i32.load (i32.const 16404)))
   (call $sendAll (i32.const 3072) (i32.const ${commitLength}))
   (call $event (i32.const 21) (i32.const 0))
   (call $event (i32.const 30) (i32.const 0))
   (call $reply (i32.const 9))
   (call $report (i32.const 9540))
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
