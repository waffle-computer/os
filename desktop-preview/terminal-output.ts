import { layoutTitles } from '../src/desktop/actions'
import type { ClientProps } from '../src/desktop/contracts'
import waffle from '../src/desktop/waffle.png'

const Sgr = {
  Reset: '\x1b[0m',
  Green: '\x1b[32m',
  Blue: '\x1b[94m',
  Magenta: '\x1b[95m',
  Muted: '\x1b[90m',
  Foreground: '\x1b[38;2;',
  Background: '\x1b[48;2;',
} as const

const color = (ink: string, text: string) => ink + text + Sgr.Reset
export const prompt =
  color(Sgr.Blue, 'waffle-os') +
  ' ' +
  color(Sgr.Magenta, '⑂ main') +
  ' ' +
  color(Sgr.Green, '❯') +
  ' '

export const Demo = {
  Information: 'fastfetch',
  List: 'ls',
  Clear: 'clear',
  Quit: 'exit',
  Commands: 'commands',
  Lock: 'lock',
  Echo: 'echo ',
} as const

const text = new Map([
  ['pwd', '/home/user/Projects/waffle-os'],
  ['whoami', 'user'],
  ['help', 'fastfetch  ls  pwd  whoami  clear  files  settings  editor  commands  lock  exit'],
])
const project = [
  'docs/',
  'src/',
  'tests/',
  'tools/',
  'README.md',
  'index.html',
  'package.json',
  'tsconfig.json',
  'bun.lock',
  'vite.config.ts',
]
const columnWidth = Math.max(...project.map((name) => name.length)) + 4

function listing(columns: number) {
  const count = Math.max(1, Math.floor(columns / columnWidth))
  const rows: string[] = []
  for (let start = 0; start < project.length; start += count) {
    const entries = project.slice(start, start + count)
    const cells = entries.map((name, index) => {
      const value = index === entries.length - 1 ? name : name.padEnd(columnWidth)
      return name.endsWith('/') ? color(Sgr.Blue, value) : value
    })
    rows.push(cells.join(''))
  }
  return rows.join('\n')
}

const CHANNELS = 4
const ALPHA = 3
const PIXELS_PER_CELL = 2

function pixel(data: Uint8ClampedArray, index: number) {
  if (!data[index + ALPHA]) return ''
  return data.subarray(index, index + ALPHA).join(';') + 'm'
}

function block(upper: string, lower: string) {
  if (!upper && !lower) return ' '
  if (!upper) return color(Sgr.Foreground + lower, '▄')
  const background = lower ? Sgr.Background + lower : ''
  return color(Sgr.Foreground + upper + background, '▀')
}

/** One half-block per pair of source pixels keeps the original icon in scrollback. */
export async function loadMark() {
  const image = new Image()
  image.src = waffle
  await image.decode()
  const { naturalWidth: width, naturalHeight: height } = image
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')!
  context.drawImage(image, 0, 0)
  const { data } = context.getImageData(0, 0, width, height)
  const rows: string[] = []
  const stride = width * CHANNELS
  for (let start = 0; start < data.length; start += stride * PIXELS_PER_CELL) {
    let row = ''
    for (let i = start; i < start + stride; i += CHANNELS)
      row += block(pixel(data, i), pixel(data, i + stride))
    rows.push(row)
  }
  return { rows, width }
}

export type Mark = Awaited<ReturnType<typeof loadMark>>
const swatches = [
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'magenta',
  'bright_foreground',
] as const

export const layoutName = (props: ClientProps) =>
  props.phone ? 'Single' : layoutTitles[props.layout]
const FIELD_WIDTH = 8
const OS = 'Waffle OS'

function greeting(props: ClientProps, mark: Mark, columns: number) {
  const { theme } = props.preferences
  const layout = layoutName(props)
  const colors = swatches.map((name) => {
    const rgb = theme.colors[name]
      .slice(1)
      .match(/../g)!
      .map((pair) => Number.parseInt(pair, 16))
    return color(Sgr.Foreground + rgb.join(';') + 'm', '██')
  })
  const field = (label: string, value: string) => color(Sgr.Blue, label.padEnd(FIELD_WIDTH)) + value
  const info = [
    color(Sgr.Green, 'user') + '@' + color(Sgr.Blue, 'waffle'),
    color(Sgr.Muted, '-----------'),
    field('OS', OS),
    field('Shell', 'bash'),
    field('Layout', layout),
    field('Theme', theme.name),
    colors.join(''),
  ]
  const gap = '   '
  const widest = FIELD_WIDTH + Math.max(layout.length, theme.name.length, OS.length)
  if (columns < mark.width + gap.length + widest) return mark.rows.concat(info).join('\n')
  const top = Math.floor((info.length - mark.rows.length) / 2)
  return info
    .map((line, i) => (mark.rows[i - top] ?? ' '.repeat(mark.width)) + gap + line)
    .join('\n')
}

export function output(line: string, props: ClientProps, mark: Mark, columns: number) {
  if (line === Demo.Information) return greeting(props, mark, columns)
  if (line === Demo.List) return listing(columns)
  if (line.startsWith(Demo.Echo)) return line.slice(Demo.Echo.length)
  return text.get(line) ?? 'Preview terminal. Type help to see available examples.'
}
