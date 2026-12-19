import { describe, expect, test } from 'bun:test'
import {
  logicalSurfaceSize,
  mapSurfaceDamageToBuffer,
  resolveBufferDamage,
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
