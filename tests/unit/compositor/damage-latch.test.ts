import { describe, expect, test } from 'bun:test'
import {
  FrameRevisionLatch,
  logicalSurfaceSize,
  mapSurfaceDamageToBuffer,
  resolveBufferDamage,
  RevisionPhase,
  WlOutputTransform,
  type BufferGeometry,
} from '../../../src/compositor'

describe('SHM damage mapping and geometry resolution', () => {
  test('forces full refresh on first commit or incompatible geometry', () => {
    const geom: BufferGeometry = {
      width: 200,
      height: 100,
      scale: 2,
      transform: WlOutputTransform.Normal,
      viewport: null,
    }
    expect(resolveBufferDamage(null, geom, [{ x: 1, y: 1, width: 5, height: 5 }], [])).toEqual([
      { x: 0, y: 0, width: 200, height: 100 },
    ])

    const resized: BufferGeometry = { ...geom, width: 240 }
    expect(resolveBufferDamage(geom, resized, [{ x: 1, y: 1, width: 5, height: 5 }], [])).toEqual([
      { x: 0, y: 0, width: 240, height: 100 },
    ])
  })

  test('maps surface damage through viewport, scale, and 90-degree transform and clips to buffer', () => {
    const geom: BufferGeometry = {
      width: 100,
      height: 200,
      scale: 2,
      transform: WlOutputTransform.V90,
      viewport: null,
    }
    expect(logicalSurfaceSize(geom)).toEqual({ width: 100, height: 50 })

    // Surface rect (10, 5, 20, 10) at scale 2 -> (20, 10, 40, 20), inverted 90° in 100x200 buffer:
    // x = 100 - 30 = 70, y = 20, w = 20, h = 40
    expect(mapSurfaceDamageToBuffer({ x: 10, y: 5, width: 20, height: 10 }, geom)).toEqual({
      x: 70,
      y: 20,
      width: 20,
      height: 40,
    })

    // Viewport cropping & scaling
    const vpGeom: BufferGeometry = {
      width: 400,
      height: 200,
      scale: 1,
      transform: WlOutputTransform.Normal,
      viewport: {
        srcX: 100,
        srcY: 50,
        srcWidth: 200,
        srcHeight: 100,
        dstWidth: 100,
        dstHeight: 50,
      },
    }
    expect(logicalSurfaceSize(vpGeom)).toEqual({ width: 100, height: 50 })
    // dst (10, 5, 20, 10) maps 2x into src offset (100, 50) -> (120, 60, 40, 20)
    expect(mapSurfaceDamageToBuffer({ x: 10, y: 5, width: 20, height: 10 }, vpGeom)).toEqual({
      x: 120,
      y: 60,
      width: 40,
      height: 20,
    })
  })

  test('merges carried, buffer, and surface damage and collapses huge lists to bounding rect', () => {
    const geom: BufferGeometry = {
      width: 100,
      height: 100,
      scale: 1,
      transform: WlOutputTransform.Normal,
      viewport: null,
    }
    const merged = resolveBufferDamage(
      geom,
      geom,
      [{ x: 10, y: 10, width: 10, height: 10 }],
      [{ x: 50, y: 50, width: 80, height: 80 }],
      [{ x: -5, y: 0, width: 10, height: 5 }],
    )
    expect(merged).toEqual([
      { x: 0, y: 0, width: 5, height: 5 },
      { x: 50, y: 50, width: 50, height: 50 },
      { x: 10, y: 10, width: 10, height: 10 },
    ])

    const many = Array.from({ length: 20 }, (_, i) => ({ x: i * 2, y: i, width: 2, height: 2 }))
    expect(resolveBufferDamage(geom, geom, [], many)).toEqual([
      { x: 0, y: 0, width: 40, height: 21 },
    ])
  })
})

describe('FrameRevisionLatch', () => {
  test('latches newest ready revision per group, supersedes older ones, and holds active until ack', () => {
    const latch = new FrameRevisionLatch<string>()
    latch.stage('win-1', 1, 'rev1')
    latch.stage('win-1', 2, 'rev2')
    latch.stage('win-1', 3, 'rev3')
    latch.markReady('win-1', 1)
    latch.markReady('win-1', 2)
    // rev3 is still staged (not ready)

    const first = latch.latchReady()
    expect(first.latched.map((r) => r.revision)).toEqual([2])
    expect(first.latched[0]!.phase).toBe(RevisionPhase.Latched)
    expect(first.superseded.map((r) => r.revision)).toEqual([1])
    expect(latch.activeRevision('win-1')).toBeNull()

    // While rev2 is latched, marking rev3 ready does not double-latch until ack
    latch.markReady('win-1', 3)
    expect(latch.latchReady().latched).toEqual([])

    const applied = latch.acknowledge('win-1', 2)
    expect(applied?.payload).toBe('rev2')
    expect(latch.activeRevision('win-1')?.revision).toBe(2)

    const second = latch.latchReady()
    expect(second.latched.map((r) => r.revision)).toEqual([3])
    expect(latch.activeRevision('win-1')?.revision).toBe(2)

    // Removing group returns any unacknowledged revisions for cleanup
    const dropped = latch.removeGroup('win-1')
    expect(dropped.map((r) => r.revision)).toEqual([3])
  })
})
