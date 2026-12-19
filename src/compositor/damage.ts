import type { Rect, ViewportSnapshot } from './ports'
import { WlOutputTransform } from './protocol/enums'

export interface BufferGeometry {
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly transform: number
  readonly viewport: ViewportSnapshot | null
}

const MAX_DAMAGE_RECTS = 16

const MAX_BUFFER_SIZE = 0x7fffffff
/** Damage to all of a buffer, whatever its size. */
export const EVERYTHING: Rect = { x: 0, y: 0, width: MAX_BUFFER_SIZE, height: MAX_BUFFER_SIZE }

export function isSwappedTransform(transform: number): boolean {
  return (
    transform === WlOutputTransform.V90 ||
    transform === WlOutputTransform.V270 ||
    transform === WlOutputTransform.Flipped90 ||
    transform === WlOutputTransform.Flipped270
  )
}

export function logicalSurfaceSize(geom: BufferGeometry): { width: number; height: number } {
  if (geom.viewport && geom.viewport.dstWidth > 0 && geom.viewport.dstHeight > 0) {
    return { width: geom.viewport.dstWidth, height: geom.viewport.dstHeight }
  }
  if (geom.viewport && geom.viewport.srcWidth > 0 && geom.viewport.srcHeight > 0) {
    return {
      width: Math.ceil(geom.viewport.srcWidth),
      height: Math.ceil(geom.viewport.srcHeight),
    }
  }
  const swapped = isSwappedTransform(geom.transform)
  const rawW = swapped ? geom.height : geom.width
  const rawH = swapped ? geom.width : geom.height
  return {
    width: Math.max(1, Math.ceil(rawW / geom.scale)),
    height: Math.max(1, Math.ceil(rawH / geom.scale)),
  }
}

export function geometriesCompatible(prev: BufferGeometry | null, next: BufferGeometry): boolean {
  if (!prev) return false
  if (
    prev.width !== next.width ||
    prev.height !== next.height ||
    prev.scale !== next.scale ||
    prev.transform !== next.transform
  ) {
    return false
  }
  const a = prev.viewport
  const b = next.viewport
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return (
    a.srcX === b.srcX &&
    a.srcY === b.srcY &&
    a.srcWidth === b.srcWidth &&
    a.srcHeight === b.srcHeight &&
    a.dstWidth === b.dstWidth &&
    a.dstHeight === b.dstHeight
  )
}

export function clipRect(rect: Rect, width: number, height: number): Rect | null {
  const x0 = Math.max(0, Math.floor(rect.x))
  const y0 = Math.max(0, Math.floor(rect.y))
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width))
  const y1 = Math.min(height, Math.ceil(rect.y + rect.height))
  if (x1 <= x0 || y1 <= y0) return null
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const width = Math.min(a.x + a.width, b.x + b.width) - x
  const height = Math.min(a.y + a.height, b.y + b.height) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

/** The smallest rectangle around both. */
export function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

function mapThroughViewport(rect: Rect, geom: BufferGeometry): Rect {
  const vp = geom.viewport
  if (!vp) return rect
  const hasSrc = vp.srcWidth > 0 && vp.srcHeight > 0
  const hasDst = vp.dstWidth > 0 && vp.dstHeight > 0
  if (!hasSrc && !hasDst) return rect

  const swapped = isSwappedTransform(geom.transform)
  const fullSrcW = (swapped ? geom.height : geom.width) / geom.scale
  const fullSrcH = (swapped ? geom.width : geom.height) / geom.scale
  const srcX = hasSrc ? vp.srcX : 0
  const srcY = hasSrc ? vp.srcY : 0
  const srcW = hasSrc ? vp.srcWidth : fullSrcW
  const srcH = hasSrc ? vp.srcHeight : fullSrcH
  const dstW = hasDst ? vp.dstWidth : srcW
  const dstH = hasDst ? vp.dstHeight : srcH
  if (dstW <= 0 || dstH <= 0) return rect

  const scaleX = srcW / dstW
  const scaleY = srcH / dstH
  return {
    x: srcX + rect.x * scaleX,
    y: srcY + rect.y * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  }
}

function invertTransform(rect: Rect, width: number, height: number, transform: number): Rect {
  const x0 = rect.x
  const y0 = rect.y
  const x1 = rect.x + rect.width
  const y1 = rect.y + rect.height
  switch (transform) {
    case WlOutputTransform.Normal:
      return rect
    case WlOutputTransform.V90:
      return { x: width - y1, y: x0, width: y1 - y0, height: x1 - x0 }
    case WlOutputTransform.V180:
      return { x: width - x1, y: height - y1, width: x1 - x0, height: y1 - y0 }
    case WlOutputTransform.V270:
      return { x: y0, y: height - x1, width: y1 - y0, height: x1 - x0 }
    case WlOutputTransform.Flipped:
      return { x: width - x1, y: y0, width: x1 - x0, height: y1 - y0 }
    case WlOutputTransform.Flipped90:
      return { x: width - y1, y: height - x1, width: y1 - y0, height: x1 - x0 }
    case WlOutputTransform.Flipped180:
      return { x: x0, y: height - y1, width: x1 - x0, height: y1 - y0 }
    case WlOutputTransform.Flipped270:
      return { x: y0, y: x0, width: y1 - y0, height: x1 - x0 }
    default:
      return rect
  }
}

export function mapSurfaceDamageToBuffer(rect: Rect, geom: BufferGeometry): Rect | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  const inSource = mapThroughViewport(rect, geom)
  const scaled: Rect = {
    x: inSource.x * geom.scale,
    y: inSource.y * geom.scale,
    width: inSource.width * geom.scale,
    height: inSource.height * geom.scale,
  }
  const inBuffer = invertTransform(scaled, geom.width, geom.height, geom.transform)
  return clipRect(inBuffer, geom.width, geom.height)
}

export function boundingRect(rects: readonly Rect[]): Rect {
  let minX = rects[0]!.x
  let minY = rects[0]!.y
  let maxX = minX + rects[0]!.width
  let maxY = minY + rects[0]!.height
  for (let i = 1; i < rects.length; i++) {
    const r = rects[i]!
    if (r.x < minX) minX = r.x
    if (r.y < minY) minY = r.y
    if (r.x + r.width > maxX) maxX = r.x + r.width
    if (r.y + r.height > maxY) maxY = r.y + r.height
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** Damage that waits for more. A client may never stop adding to it, so the list stays short. */
export function joinDamage(earlier: readonly Rect[], later: readonly Rect[]): Rect[] {
  const all = earlier.concat(later)
  return all.length > MAX_DAMAGE_RECTS ? [boundingRect(all)] : all
}

export function resolveBufferDamage(
  prevGeom: BufferGeometry | null,
  nextGeom: BufferGeometry,
  surfaceDamage: readonly Rect[],
  bufferDamage: readonly Rect[],
  carriedDamage: readonly Rect[] = [],
): Rect[] {
  const full: Rect = { x: 0, y: 0, width: nextGeom.width, height: nextGeom.height }
  if (!geometriesCompatible(prevGeom, nextGeom)) {
    return [full]
  }
  const out: Rect[] = []
  for (const r of carriedDamage) {
    const clipped = clipRect(r, nextGeom.width, nextGeom.height)
    if (clipped) out.push(clipped)
  }
  for (const r of bufferDamage) {
    const clipped = clipRect(r, nextGeom.width, nextGeom.height)
    if (clipped) out.push(clipped)
  }
  for (const r of surfaceDamage) {
    const mapped = mapSurfaceDamageToBuffer(r, nextGeom)
    if (mapped) out.push(mapped)
  }
  if (out.length > MAX_DAMAGE_RECTS) {
    return [boundingRect(out)]
  }
  return out
}
