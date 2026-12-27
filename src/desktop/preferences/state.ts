import { LayoutMode, type LayoutModeValue } from '../../wm/contract'
import { themes, type Theme, type Wallpaper } from '../themes'

export interface Controls {
  readonly opacity: number
  readonly blur: number
  readonly font: number
  readonly clock24: boolean
  readonly motion: boolean
}

export interface Preferences extends Controls {
  readonly theme: Theme
  readonly wall: Wallpaper
  readonly custom?: Wallpaper
  readonly layout: LayoutModeValue
}

export const ranges = {
  opacity: { min: 60, max: 100 },
  blur: { min: 0, max: 32 },
  font: { min: 12, max: 22 },
} as const

export const CUSTOM = 'custom'
const KEY = 'waffle.desktop.preferences'

export type StoragePort = Pick<Storage, 'getItem' | 'setItem'>

function number(value: unknown, { min, max }: { min: number; max: number }, fallback: number) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  return value >= min && value <= max ? value : fallback
}

export function controls(input: Partial<Controls>, fallback: Controls): Controls {
  return {
    opacity: number(input.opacity, ranges.opacity, fallback.opacity),
    blur: number(input.blur, ranges.blur, fallback.blur),
    font: number(input.font, ranges.font, fallback.font),
    clock24: typeof input.clock24 === 'boolean' ? input.clock24 : fallback.clock24,
    motion: typeof input.motion === 'boolean' ? input.motion : fallback.motion,
  }
}

function read(storage?: StoragePort) {
  try {
    const json = (storage ?? localStorage).getItem(KEY)
    const data: unknown = json && JSON.parse(json)
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, unknown>
  } catch {
    // Sandboxed pages and browsers with storage disabled use session defaults.
  }
  return {}
}

export function restore(storage?: StoragePort) {
  const saved = read(storage)
  const theme = themes.find((item) => item.key === saved.theme) ?? themes[0]
  const wall = theme.wallpapers.find((item) => item.key === saved.wall) ?? theme.wallpapers[0]
  const layout =
    Object.values(LayoutMode).find((mode) => mode === saved.layout) ?? LayoutMode.Floating
  const values = controls(saved, {
    opacity: 82,
    blur: 18,
    font: 15,
    clock24: true,
    motion: !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  })
  return {
    current: Object.freeze({ ...values, layout, theme, wall }),
    selectedCustom: saved.wall === CUSTOM,
  }
}

export function remember(
  storage: StoragePort | undefined,
  prefs: Preferences,
  selectedCustom: boolean,
) {
  const { theme, wall, layout } = prefs
  const json = JSON.stringify({
    opacity: prefs.opacity,
    blur: prefs.blur,
    clock24: prefs.clock24,
    font: prefs.font,
    motion: prefs.motion,
    layout,
    theme: theme.key,
    wall: selectedCustom ? CUSTOM : wall.key,
  })
  try {
    const target = storage ?? localStorage
    target.setItem(KEY, json)
  } catch {
    // Settings still apply to the current desktop if the browser denies writes.
  }
}
