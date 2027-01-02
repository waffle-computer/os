import { LayoutMode, REDUCED_MOTION_QUERY, type LayoutModeValue } from '../../wm/contract'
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

export function browserStorage() {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

function parse(json: string | null) {
  try {
    const data: unknown = json && JSON.parse(json)
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, unknown>
  } catch {
    // A malformed record starts with the desktop defaults.
  }
  return {}
}

function validated(json: string | null) {
  const saved = parse(json)
  const theme = themes.find((item) => item.key === saved.theme) ?? themes[0]
  const wall = theme.wallpapers.find((item) => item.key === saved.wall) ?? theme.wallpapers[0]
  const layout =
    Object.values(LayoutMode).find((mode) => mode === saved.layout) ?? LayoutMode.Floating
  const values = controls(saved, {
    opacity: 82,
    blur: 18,
    font: 15,
    clock24: true,
    motion: !globalThis.matchMedia?.(REDUCED_MOTION_QUERY).matches,
  })
  const selection = {
    theme: theme.key,
    wall: saved.wall === CUSTOM ? CUSTOM : wall.key,
    image: identifier(saved.image),
    choice: identifier(saved.choice),
  }
  return { current: Object.freeze({ ...values, layout, theme, wall }), selection }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function identifier(value: unknown) {
  return typeof value === 'string' && UUID.test(value) ? value : undefined
}

export function restore(storage: StoragePort | null) {
  try {
    return validated(storage?.getItem(KEY) ?? null)
  } catch {
    return validated(null)
  }
}

export type Selection = ReturnType<typeof restore>['selection']

export function sameSelection(a: Selection, b: Selection) {
  return a.theme === b.theme && a.wall === b.wall && a.image === b.image && a.choice === b.choice
}

interface Saved extends Controls, Selection {
  readonly layout: LayoutModeValue
}

interface EditEvents {
  written?(): void
  settled?(): void
}

// The lock covers the synchronous update. A guarded change commits with its write.
// Other controls can settle locally even if the browser denies storage.
export async function edit(
  storage: StoragePort | null,
  signal: AbortSignal,
  change: (latest: Saved) => Partial<Saved> | undefined,
  events?: EditEvents,
): Promise<Selection | undefined> {
  let written = false
  function publish() {
    if (!storage || signal.aborted) return
    const { current, selection } = validated(storage.getItem(KEY))
    const latest = { ...current, ...selection }
    const patch = change(latest)
    if (!patch) return
    storage.setItem(KEY, JSON.stringify({ ...latest, ...patch }))
    written = true
    events?.written?.()
    return selection
  }
  try {
    if (!storage || signal.aborted) return
    const locks = globalThis.navigator?.locks
    if (locks) return await locks.request(KEY, { signal }, publish)
    return publish()
  } catch (error) {
    if (written) throw error
    // Sandboxed pages and browsers with storage disabled retain local controls.
    return
  } finally {
    if (!signal.aborted) events?.settled?.()
  }
}
