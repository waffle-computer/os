export const CursorConst = {
  MaxDimensionPx: 128,
} as const

export interface CursorImageDescriptor {
  readonly url: string
  readonly width: number
  readonly height: number
  readonly hotspotX: number
  readonly hotspotY: number
  readonly scale: number
}

export function buildCursorCssValue(cursor: CursorImageDescriptor | null): string {
  if (cursor === null) return 'none'
  const scale = cursor.scale > 0 ? cursor.scale : 1
  const logicalW = cursor.width / scale
  const logicalH = cursor.height / scale
  if (
    logicalW <= 0 ||
    logicalH <= 0 ||
    logicalW > CursorConst.MaxDimensionPx ||
    logicalH > CursorConst.MaxDimensionPx
  ) {
    return 'auto'
  }
  const hx = Math.max(0, Math.min(Math.round(logicalW) - 1, Math.round(cursor.hotspotX)))
  const hy = Math.max(0, Math.min(Math.round(logicalH) - 1, Math.round(cursor.hotspotY)))
  return `url("${cursor.url}") ${hx} ${hy}, auto`
}

export class CursorUrlManager {
  readonly #revoke: (url: string) => void
  #currentUrl: string | null = null

  constructor(revoke: (url: string) => void = (url) => URL.revokeObjectURL(url)) {
    this.#revoke = revoke
  }

  get currentUrl(): string | null {
    return this.#currentUrl
  }

  replace(nextUrl: string | null): void {
    if (this.#currentUrl !== null && this.#currentUrl !== nextUrl) {
      this.#revoke(this.#currentUrl)
    }
    this.#currentUrl = nextUrl
  }

  dispose(): void {
    this.replace(null)
  }
}
