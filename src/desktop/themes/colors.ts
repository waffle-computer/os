import { parse } from 'smol-toml'
import type { TerminalAppearance } from '../../terminal/appearance'

export const Mode = { Dark: 'dark', Light: 'light' } as const
// At the default 15 px, JetBrains Mono measures 9 × 20 px. Ghostty fits it to 9 × 18 cells.
const DESKTOP_LINE_HEIGHT = 0.92

// Omarchy's default/themed/ghostty.conf.tpl names the ANSI slots in this order.
const ansi = [
  'background',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'foreground',
  'muted',
  'bright_red',
  'bright_green',
  'bright_yellow',
  'bright_blue',
  'bright_magenta',
  'bright_cyan',
  'bright_foreground',
] as const
const required = [
  ...ansi,
  'accent',
  'selection',
  'dark_background',
  'darker_background',
  'lighter_background',
  'dark_foreground',
  'light_foreground',
] as const

type Colors = Readonly<Record<(typeof required)[number] | 'orange' | 'brown', string>>

function hex(value: unknown): string {
  if (typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value))
    throw new TypeError('Expected an Omarchy color in #RRGGBB format')
  return value
}

// Monochrome themes omit orange and brown. Follow omarchy-theme-color's defaults.
function halfIntensity(color: string): string {
  return color.replace(/[\da-f]{2}/gi, (pair) =>
    Math.round(Number.parseInt(pair, 16) / 2)
      .toString(16)
      .padStart(2, '0'),
  )
}

export function parsePalette(source: string) {
  const data = parse(source)
  const { mode } = data
  if (mode !== Mode.Dark && mode !== Mode.Light) throw new TypeError('Invalid Omarchy mode')
  const entries = required.map((key) => [key, hex(data[key])])
  const orange = hex(data.orange ?? data.yellow)
  const brown = hex(data.brown ?? halfIntensity(orange))
  const colors: Colors = Object.freeze({ ...Object.fromEntries(entries), orange, brown })
  return { mode, colors }
}

export function desktopFont(size: number) {
  return { size, lineHeight: DESKTOP_LINE_HEIGHT }
}

export function terminalAppearance(colors: Colors, size: number): TerminalAppearance {
  return {
    font: desktopFont(size),
    palette: {
      background: colors.background,
      foreground: colors.foreground,
      cursor: colors.bright_foreground,
      selectionBackground: colors.selection,
      selectionForeground: colors.bright_foreground,
      ansi: ansi.map((key) => colors[key]),
    },
  }
}
