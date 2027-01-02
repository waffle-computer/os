import { fitTerminalFont, type Terminal, type TerminalTheme } from 'ghostty-webgpu'

/** Colors are opaque #RRGGBB. ANSI entries run from black through bright white. */
export interface TerminalPalette {
  readonly background?: string
  readonly foreground?: string
  readonly cursor?: string
  readonly cursorText?: string
  readonly selectionBackground?: string
  readonly selectionForeground?: string
  readonly ansi?: readonly string[]
}

export interface TerminalAppearance {
  /** A literal CSS font-family list and a size from 6 to 96 CSS pixels. */
  readonly font?: {
    readonly family?: string
    readonly size?: number
    /** Multiplier of Ghostty's measured font box. */
    readonly lineHeight?: number
  }
  readonly palette?: TerminalPalette
}

const FAMILY = '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace'
const SIZE = 16
const MIN_SIZE = 6
const MAX_SIZE = 96
// A replacement with no override restores Ghostty's default, including after leaving Desktop.
const LINE_HEIGHT = 1.2
const MIN_LINE_HEIGHT = 0.5
const BACKDROP = '--wos-terminal-background'
const DEFAULT_BACKGROUND = '#11131a'
const DEFAULT_MINIMUM_CONTRAST = 1
const CUBE_LEVELS = [0, 0x5f, 0x87, 0xaf, 0xd7, 0xff] as const
const CUBE_SIZE = CUBE_LEVELS.length
const CUBE_START = 16
const GRAY_START = 232
const GRAY_BASE = 8
const GRAY_STEP = 10
const PALETTE_LENGTH = 256
const ANSI = [
  '#34394a',
  '#ff8585',
  '#95d99d',
  '#ffc53d',
  '#88baff',
  '#d89af6',
  '#79dce3',
  '#dcdfea',
  '#8991a6',
  '#ffa9a2',
  '#b2f5bc',
  '#ffdc83',
  '#a4ccff',
  '#edbcff',
  '#a8f6fa',
  '#ffffff',
]

function buildExtendedPalette() {
  const extended: { readonly r: number; readonly g: number; readonly b: number }[] = []
  for (let i = CUBE_START; i < GRAY_START; i++) {
    const offset = i - CUBE_START
    const r = CUBE_LEVELS[Math.floor(offset / (CUBE_SIZE * CUBE_SIZE))]!
    const g = CUBE_LEVELS[Math.floor((offset % (CUBE_SIZE * CUBE_SIZE)) / CUBE_SIZE)]!
    const b = CUBE_LEVELS[offset % CUBE_SIZE]!
    extended.push({ r, g, b })
  }
  for (let i = GRAY_START; i < PALETTE_LENGTH; i++) {
    const level = GRAY_BASE + GRAY_STEP * (i - GRAY_START)
    extended.push({ r: level, g: level, b: level })
  }
  return extended
}

const EXTENDED_PALETTE = buildExtendedPalette()

function rgb(hex: string) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex))
    throw new TypeError('Expected a terminal color in #RRGGBB format')
  const channel = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16)
  return { r: channel(1), g: channel(3), b: channel(5) }
}

function fontSettings({
  family = FAMILY,
  size = SIZE,
  lineHeight = LINE_HEIGHT,
}: NonNullable<TerminalAppearance['font']>) {
  if (typeof family !== 'string' || !family.trim() || /[();]/.test(family))
    throw new TypeError('Expected a literal CSS font-family list')
  if (
    family !== FAMILY &&
    (!CSS.supports('font-family', family) || !CSS.supports('font', SIZE + 'px ' + family))
  )
    throw new TypeError('Expected a CSS font-family list')
  if (!Number.isFinite(size) || size < MIN_SIZE || size > MAX_SIZE)
    throw new RangeError(
      `Terminal font size must be between ${MIN_SIZE} and ${MAX_SIZE} CSS pixels`,
    )
  if (!Number.isFinite(lineHeight) || lineHeight < MIN_LINE_HEIGHT)
    throw new RangeError(`Terminal line height must be at least ${MIN_LINE_HEIGHT}`)
  return { family, size, lineHeight, weight: 400, boldWeight: 700, letterSpacing: 0 }
}

/** Fit ordinary text to the same device-pixel grid as a terminal in this document. */
export function bindTerminalFont(
  element: HTMLElement,
  options: NonNullable<TerminalAppearance['font']>,
) {
  const font = fontSettings(options)
  const doc = element.ownerDocument
  const view = doc.defaultView!
  const lifetime = new AbortController()
  const { signal } = lifetime
  const { style } = element
  style.fontFamily = font.family
  style.fontSize = font.size + 'px'
  style.fontWeight = String(font.weight)

  function fit() {
    const grid = fitTerminalFont(doc, font, view.devicePixelRatio)
    style.lineHeight = grid.cssCellHeight + 'px'
    style.letterSpacing = `calc(${grid.cssCellWidth}px - 1ch)`
  }

  function watchResolution() {
    fit()
    const resolution = view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`)
    resolution.addEventListener('change', watchResolution, { once: true, signal })
  }
  watchResolution()
  doc.fonts.addEventListener('loadingdone', fit, { signal })
  return () => lifetime.abort()
}

function resolve(options: TerminalAppearance) {
  const { font = {}, palette = {} } = options
  for (const part of [options, font, palette]) {
    if (!part || typeof part !== 'object' || Array.isArray(part))
      throw new TypeError('Expected terminal appearance options')
  }
  const {
    background = DEFAULT_BACKGROUND,
    foreground = '#dcdfea',
    cursor = '#ffc53d',
    cursorText = background,
    selectionBackground = '#425273',
    selectionForeground = '#ffffff',
    ansi = ANSI,
  } = palette
  if (!Array.isArray(ansi) || ansi.length !== ANSI.length)
    throw new RangeError('Expected 16 ANSI colors')
  const ansiRgb = Array.from(ansi, rgb)
  const theme: TerminalTheme = {
    background: rgb(background),
    foreground: rgb(foreground),
    cursor: rgb(cursor),
    cursorText: rgb(cursorText),
    selectionBackground: rgb(selectionBackground),
    selectionForeground: rgb(selectionForeground),
    minimumContrast: DEFAULT_MINIMUM_CONTRAST,
    palette: ansiRgb.concat(EXTENDED_PALETTE),
  }
  return {
    font: fontSettings(font),
    background,
    foreground,
    selection: { background: selectionBackground, foreground: selectionForeground },
    ansi: ansiRgb,
    theme,
  }
}

export type ResolvedTerminalAppearance = ReturnType<typeof resolve>

type Target = Pick<Terminal, 'appearance' | 'setAppearance'>

interface BoundStage {
  written: boolean
}

/** One appearance per page. A terminal joins only once open, reading the latest settings. */
export class TerminalStyles {
  #current: ResolvedTerminalAppearance
  readonly #targets = new Set<Target>()
  readonly #stages = new Map<HTMLElement, BoundStage>()
  readonly #followers = new Set<(appearance: ResolvedTerminalAppearance) => void>()

  constructor(options: TerminalAppearance = {}) {
    this.#current = resolve(options)
  }

  get font() {
    return this.#current.font
  }

  /** Snapshot of the resolved font and 256-color theme for `Terminal.create()`. */
  snapshot(): ResolvedTerminalAppearance {
    return this.#current
  }

  bindBackdrop(stage: HTMLElement, signal: AbortSignal): void {
    signal.throwIfAborted()
    const { style } = stage
    const previous = style.getPropertyValue(BACKDROP)
    const priority = style.getPropertyPriority(BACKDROP)
    const value = this.#current.background
    const written = value !== DEFAULT_BACKGROUND || Boolean(previous)
    const entry: BoundStage = { written }
    this.#stages.set(stage, entry)
    if (written) style.setProperty(BACKDROP, value)
    signal.addEventListener(
      'abort',
      () => {
        this.#stages.delete(stage)
        if (entry.written) style.setProperty(BACKDROP, previous, priority)
      },
      { once: true },
    )
  }

  set(options: TerminalAppearance = {}): void {
    this.#current = resolve(options)
    for (const [stage, entry] of this.#stages) {
      entry.written = true
      stage.style.setProperty(BACKDROP, this.#current.background)
    }
    for (const target of this.#targets) this.#apply(target)
    for (const follow of this.#followers) follow(this.#current)
  }

  /** For plain text that has to look like a terminal: called now and after each change. */
  follow(apply: (appearance: ResolvedTerminalAppearance) => void): () => void {
    apply(this.#current)
    this.#followers.add(apply)
    return () => this.#followers.delete(apply)
  }

  bind(target: Target, applied?: ResolvedTerminalAppearance): () => void {
    if (applied !== this.#current) this.#apply(target)
    this.#targets.add(target)
    return () => this.#targets.delete(target)
  }

  #apply(target: Target): void {
    const { font, ansi, theme } = this.#current
    const base = target.appearance.theme
    const palette = ansi.concat(base.palette.slice(ANSI.length))
    target.setAppearance({
      font,
      theme: { ...base, ...theme, minimumContrast: base.minimumContrast, palette },
    })
  }
}
