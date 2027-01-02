import { invalidArguments, isName } from '../session/commands/desktop-options'
import { DestinationKind, Direction, Region, type Destination } from '../wm/core'
import type { PlaceInput, ListInput, FocusInput } from './contract'
import type { Arguments, Grammar } from './declaration'

const AT = '--at'
const beside = new Map([
  ['--left-of', Direction.Left],
  ['--right-of', Direction.Right],
  ['--above', Direction.Up],
  ['--below', Direction.Down],
])
const regions = Object.values(Region)

function destination(option: string, value?: string): Destination | undefined {
  if (value === undefined) {
    const region = regions.find((item) => item === option)
    if (region) return { kind: DestinationKind.Region, region }
    return
  }
  const side = beside.get(option)
  if (side && isName(value)) return { kind: DestinationKind.Beside, side, windowId: value }
  if (option !== AT || !/^-?\d+,-?\d+$/.test(value)) return
  const [x, y] = value.split(',').map(Number)
  if (Number.isSafeInteger(x) && Number.isSafeInteger(y))
    return { kind: DestinationKind.Position, x: x!, y: y! }
}

function parsePlace(args: readonly string[]): Arguments<PlaceInput> {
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

const WINDOW =
  'Use a window ID from waffle list or a unique app name. Omit WINDOW to use the calling terminal.'

export const list: Grammar<Arguments<ListInput>> = {
  usage: '',
  details: 'Run waffle list --json for IDs, focus, desktops, output layouts and rectangles.',
  parse(words) {
    if (words.length) return invalidArguments('This command takes no arguments.')
    return { ok: true, input: {} }
  },
}

export const focus: Grammar<Arguments<FocusInput>> = {
  usage: '[WINDOW]',
  details: WINDOW + ' Restore a hidden window with waffle window focus w4.',
  parse(words) {
    if (!words.length) return { ok: true, input: {} }
    if (words.length !== 1 || !isName(words[0])) return invalidArguments('Choose one window.')
    return { ok: true, input: { target: words[0] } }
  },
}

export const place: Grammar<Arguments<PlaceInput>> = {
  usage: '[WINDOW] REGION | --at X,Y | --left-of, --right-of, --above, --below WINDOW',
  details:
    WINDOW +
    ' Use Floating for exact rectangles and --at. Try waffle window place Files left-half or waffle window place --at 80,60. In Tiling, try waffle window place w4 --left-of w2. Regions include ' +
    regions.join(', ') +
    '.',
  parse: parsePlace,
}
