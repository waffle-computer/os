import {
  InterfaceName as I,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSurfaceRequest,
} from '../../src/compositor'
import { concatWaylandBytes, encodeWaylandReq } from '../wayland-helpers'
import { toWatHex } from './wayland-client'

export const INHERITED_FD = 100
export const SUCCESSOR = '/home/user/next-gpu'

export function execWithSocket() {
  const request = new TextEncoder().encode(
    JSON.stringify({
      executable: SUCCESSOR,
      argv: [SUCCESSOR],
      cwd: '/',
      env: {},
      exactDescriptors: true,
    }),
  )
  return `
    (data (i32.const 12288) "${toWatHex(request)}")
    (func (export "_start")
      (call $connectSocket)
      (call $check (i32.ne (call $dup (global.get $fd) (i32.const ${INHERITED_FD}) (i32.const 2)) (i32.const ${INHERITED_FD})))
      (drop (call $exec (i32.const 12288) (i32.const ${request.length})))
      (call $exit (i32.const 93)))`
}

// After a denied GPU bind, use that same Wayland connection to publish a red SHM image.
export function inheritedShmFrame() {
  const pool = encodeWaylandReq(4, I.WlShm, WlShmRequest.CreatePool, [20, 0, 64 * 64 * 4])
  const frame = concatWaylandBytes([
    encodeWaylandReq(20, I.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      21,
      0,
      64,
      64,
      256,
      WlShmFormat.Xrgb8888,
    ]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, 64, 64]),
    encodeWaylandReq(10, I.WlSurface, WlSurfaceRequest.Commit),
  ])
  return `
    (data (i32.const 10240) "${toWatHex(pool)}")
    (data (i32.const 11264) "${toWatHex(frame)}")
    (data (i32.const 12000) "shm")
    (func $shm (local $p i32)
      (call $check (call $memfd (i32.const 12000) (i32.const 3) (i32.const 0) (i32.const 80)))
      (local.set $p (i32.const 32768))
      (loop $red
        (i32.store (local.get $p) (i32.const 0xffff0000))
        (local.set $p (i32.add (local.get $p) (i32.const 4)))
        (br_if $red (i32.lt_u (local.get $p) (i32.const 49152))))
      (i32.store (i32.const 100) (i32.const 32768))
      (i32.store (i32.const 104) (i32.const 16384))
      (call $check (call $write (i32.load (i32.const 80)) (i32.const 100) (i32.const 1) (i32.const 108)))
      (call $check (call $send (global.get $fd) (i32.const 10240) (i32.const ${pool.length})
        (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 80) (i32.const 1) (i32.const 112)))
      (call $sendAll (i32.const 11264) (i32.const ${frame.length}))
      (call $event (i32.const 21) (i32.const 0)))`
}
