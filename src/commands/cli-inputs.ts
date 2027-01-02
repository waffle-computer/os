import { DesktopProgram } from '../session/desktop-command'
import { DestinationKind, Direction, Region, type Destination } from '../wm/core'
import type { FocusInput, ListInput, OpenInput, PlaceInput, ThemeInput } from './contract'
import type { Arguments } from './declaration'
import { Flag, invalidArguments } from '../session/desktop-options'

const Option = { Application: '-a', Additional: '-n', At: '--at' } as const
const beside = new Map([
  ['--left-of', Direction.Left],
  ['--right-of', Direction.Right],
  ['--above', Direction.Up],
  ['--below', Direction.Down],
])
const regions = Object.values(Region)

function isName(value: string | undefined): value is string {
  return Boolean(value && !value.startsWith('-'))
}

export function parseList(args: readonly string[]): Arguments<ListInput> {
  if (args.length) return invalidArguments('This command takes no arguments.')
  return { ok: true, input: {} }
}

export function parseFocus(args: readonly string[]): Arguments<FocusInput> {
  if (!args.length) return { ok: true, input: {} }
  if (args.length !== 1 || !isName(args[0])) return invalidArguments('Choose one window.')
  return { ok: true, input: { target: args[0] } }
}

export function parseTheme(args: readonly string[]): Arguments<ThemeInput> {
  if (args.length !== 1 || !isName(args[0])) return invalidArguments('Choose one theme.')
  return { ok: true, input: { theme: args[0] } }
}

function destination(option: string, value?: string): Destination | undefined {
  if (value === undefined) {
    const region = regions.find((item) => item === option)
    if (region) return { kind: DestinationKind.Region, region }
    return
  }
  const side = beside.get(option)
  if (side && isName(value)) return { kind: DestinationKind.Beside, side, windowId: value }
  if (option !== Option.At || !/^-?\d+,-?\d+$/.test(value)) return
  const [x, y] = value.split(',').map(Number)
  if (Number.isSafeInteger(x) && Number.isSafeInteger(y))
    return { kind: DestinationKind.Position, x: x!, y: y! }
}

export function parsePlace(args: readonly string[]): Arguments<PlaceInput> {
  const named = args.length > 1 && isName(args[0])
  const index = named ? 1 : 0
  const option = args[index]
  if (!option || args.length > index + 2) return invalidArguments('Choose one destination.')
  const to = destination(option, args[index + 1])
  if (!to)
    return invalidArguments(
      'Use --at X,Y or a side and another window. Named regions include ' +
        regions.join(', ') +
        '.',
    )
  return { ok: true, input: named ? { target: args[0], to } : { to } }
}

export function parseOpen(args: readonly string[], name: string): Arguments<OpenInput> {
  if (name === DesktopProgram.XdgOpen) {
    const path = args[0] === Flag.End ? args[1] : args[0]
    const single = args[0] === Flag.End ? args.length === 2 : args.length === 1 && isName(path)
    if (!single || !path) return invalidArguments('Usage: xdg-open PATH')
    return { ok: true, input: { path } }
  }
  const input: { app?: string; path?: string; additional?: boolean } = {}
  let options = true
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    if (options && word === Flag.End) {
      options = false
      continue
    }
    const app = options && word === Option.Application
    const additional = options && word === Option.Additional
    if (app && (input.app || !isName(args[i + 1])))
      return invalidArguments('Choose one app with -a APP.')
    if (additional && input.additional) return invalidArguments('Use -n only once.')
    if (app) {
      input.app = args[++i]
      continue
    }
    if (additional) {
      input.additional = true
      continue
    }
    if (!word || input.path || (options && !isName(word)))
      return invalidArguments('Choose one path.')
    input.path = word
  }
  if (!input.path && !input.app)
    return invalidArguments('Give a path or choose an app with -a APP.')
  return { ok: true, input }
}
