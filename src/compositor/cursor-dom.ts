import { buildCursorCssValue, CursorUrlManager } from '../wm/cursor'
import { PixelFormatName, type CursorImagePayload } from './worker-protocol'

export interface AppliedCursor {
  readonly css: string
  readonly hotspotX: number
  readonly hotspotY: number
  readonly hidden: boolean
}

function pixelsToRgba(payload: CursorImagePayload): Uint8ClampedArray | null {
  if (!payload.pixels || payload.width <= 0 || payload.height <= 0) return null
  const src = new Uint8Array(payload.pixels)
  const pixelCount = payload.width * payload.height
  if (src.byteLength < pixelCount * 4) return null
  const out = new Uint8ClampedArray(pixelCount * 4)
  const forceOpaque = payload.format === PixelFormatName.Xrgb8888
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4
    const b = src[o]!
    const g = src[o + 1]!
    const r = src[o + 2]!
    const a = forceOpaque ? 255 : src[o + 3]!
    if (!forceOpaque && a > 0 && a < 255) {
      out[o] = Math.min(255, Math.round((r * 255) / a))
      out[o + 1] = Math.min(255, Math.round((g * 255) / a))
      out[o + 2] = Math.min(255, Math.round((b * 255) / a))
      out[o + 3] = a
      continue
    }
    out[o] = r
    out[o + 1] = g
    out[o + 2] = b
    out[o + 3] = a
  }
  return out
}

function rgbaToDataOrBlobUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  scale: number,
): Promise<string | null> {
  const srcCanvas = document.createElement('canvas')
  srcCanvas.width = width
  srcCanvas.height = height
  const srcCtx = srcCanvas.getContext('2d')
  if (!srcCtx) return Promise.resolve(null)
  const imageData = srcCtx.createImageData(width, height)
  imageData.data.set(rgba)
  srcCtx.putImageData(imageData, 0, 0)

  let outCanvas = srcCanvas
  if (scale > 1) {
    const logicalW = Math.max(1, Math.round(width / scale))
    const logicalH = Math.max(1, Math.round(height / scale))
    outCanvas = document.createElement('canvas')
    outCanvas.width = logicalW
    outCanvas.height = logicalH
    const outCtx = outCanvas.getContext('2d')
    if (outCtx) {
      outCtx.drawImage(srcCanvas, 0, 0, logicalW, logicalH)
    } else {
      outCanvas = srcCanvas
    }
  }
  return new Promise<string | null>((resolve) => {
    outCanvas.toBlob((blob) => {
      if (!blob) {
        resolve(null)
        return
      }
      resolve(URL.createObjectURL(blob))
    }, 'image/png')
  })
}

export class CursorDomController {
  readonly #urls = new Map<number, CursorUrlManager>()
  readonly #applied = new Map<number, AppliedCursor>()
  readonly #generations = new Map<number, number>()
  #disposed = false

  getApplied(connectionGen: number): AppliedCursor | undefined {
    return this.#applied.get(connectionGen)
  }

  async apply(
    payload: CursorImagePayload,
    onApplied: (connectionGen: number, cursor: AppliedCursor) => void,
  ): Promise<void> {
    if (this.#disposed) return
    const gen = (this.#generations.get(payload.connectionGen) ?? 0) + 1
    this.#generations.set(payload.connectionGen, gen)
    const manager = this.#ensureManager(payload.connectionGen)
    if (payload.hidden) {
      manager.replace(null)
      const applied: AppliedCursor = { css: 'none', hotspotX: 0, hotspotY: 0, hidden: true }
      this.#applied.set(payload.connectionGen, applied)
      onApplied(payload.connectionGen, applied)
      return
    }
    const scale = payload.scale > 0 ? payload.scale : 1
    const rgba = pixelsToRgba(payload)
    if (!rgba) {
      manager.replace(null)
      const applied: AppliedCursor = { css: 'auto', hotspotX: 0, hotspotY: 0, hidden: false }
      this.#applied.set(payload.connectionGen, applied)
      onApplied(payload.connectionGen, applied)
      return
    }
    const url = await rgbaToDataOrBlobUrl(rgba, payload.width, payload.height, scale)
    if (this.#disposed || this.#generations.get(payload.connectionGen) !== gen) {
      if (url) URL.revokeObjectURL(url)
      return
    }
    if (!url) return
    manager.replace(url)
    const css = buildCursorCssValue({
      url,
      width: payload.width,
      height: payload.height,
      hotspotX: payload.hotspotX,
      hotspotY: payload.hotspotY,
      scale,
    })
    const applied: AppliedCursor = {
      css,
      hotspotX: Math.max(0, Math.round(payload.hotspotX)),
      hotspotY: Math.max(0, Math.round(payload.hotspotY)),
      hidden: false,
    }
    this.#applied.set(payload.connectionGen, applied)
    onApplied(payload.connectionGen, applied)
  }

  cleanupConnection(connectionGen: number): void {
    this.#generations.set(connectionGen, (this.#generations.get(connectionGen) ?? 0) + 1)
    this.#urls.get(connectionGen)?.dispose()
    this.#urls.delete(connectionGen)
    this.#applied.delete(connectionGen)
  }

  dispose(): void {
    this.#disposed = true
    for (const manager of this.#urls.values()) manager.dispose()
    this.#urls.clear()
    this.#applied.clear()
    this.#generations.clear()
  }

  #ensureManager(connectionGen: number): CursorUrlManager {
    let manager = this.#urls.get(connectionGen)
    if (!manager) {
      manager = new CursorUrlManager()
      this.#urls.set(connectionGen, manager)
    }
    return manager
  }
}
