import type { Terminal } from 'ghostty-webgpu'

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
  readonly font?: { readonly family?: string; readonly size?: number }
  readonly palette?: TerminalPalette
}

const FAMILY = '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace'
const SIZE = 16
const MIN_SIZE = 6
const MAX_SIZE = 96
const BACKDROP = '--wos-terminal-background'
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

function rgb(hex: string) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex))
    throw new TypeError('Expected a terminal color in #RRGGBB format')
  const channel = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16)
  return { r: channel(1), g: channel(3), b: channel(5) }
}

function fontSettings({ family = FAMILY, size = SIZE }: NonNullable<TerminalAppearance['font']>) {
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
  return { family, size }
}

function resolve(options: TerminalAppearance) {
  const { font = {}, palette = {} } = options
  for (const part of [options, font, palette]) {
    if (!part || typeof part !== 'object' || Array.isArray(part))
      throw new TypeError('Expected terminal appearance options')
  }
  const {
    background = '#11131a',
    foreground = '#dcdfea',
    cursor = '#ffc53d',
    cursorText = background,
    selectionBackground = '#425273',
    selectionForeground = '#ffffff',
    ansi = ANSI,
  } = palette
  if (!Array.isArray(ansi) || ansi.length !== ANSI.length)
    throw new RangeError('Expected 16 ANSI colors')
  return {
    font: fontSettings(font),
    background,
    theme: {
      background: rgb(background),
      foreground: rgb(foreground),
      cursor: rgb(cursor),
      cursorText: rgb(cursorText),
      selectionBackground: rgb(selectionBackground),
      selectionForeground: rgb(selectionForeground),
      palette: Array.from(ansi, rgb),
    },
  }
}

type Target = Pick<Terminal, 'appearance' | 'setAppearance'>

/** One appearance per page. A terminal joins only once open, reading the latest settings. */
export class TerminalStyles {
  #current: ReturnType<typeof resolve>
  readonly #targets = new Set<Target>()
  readonly #stages = new Set<HTMLElement>()

  constructor(options: TerminalAppearance = {}) {
    this.#current = resolve(options)
  }

  get font() {
    return this.#current.font
  }

  bindBackdrop(stage: HTMLElement, signal: AbortSignal): void {
    signal.throwIfAborted()
    const { style } = stage
    const previous = style.getPropertyValue(BACKDROP)
    const priority = style.getPropertyPriority(BACKDROP)
    this.#stages.add(stage)
    style.setProperty(BACKDROP, this.#current.background)
    signal.addEventListener(
      'abort',
      () => {
        this.#stages.delete(stage)
        style.setProperty(BACKDROP, previous, priority)
      },
      { once: true },
    )
  }

  set(options: TerminalAppearance = {}): void {
    this.#current = resolve(options)
    for (const stage of this.#stages) stage.style.setProperty(BACKDROP, this.#current.background)
    for (const target of this.#targets) this.#apply(target)
  }

  bind(target: Target): () => void {
    this.#apply(target)
    this.#targets.add(target)
    return () => this.#targets.delete(target)
  }

  #apply(target: Target): void {
    const { font, theme } = this.#current
    const base = target.appearance.theme
    const palette = theme.palette.concat(base.palette.slice(ANSI.length))
    target.setAppearance({ font, theme: { ...base, ...theme, palette } })
  }
}
