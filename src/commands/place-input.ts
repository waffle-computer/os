import { invalidArguments, isName } from '../session/desktop-options'
import { DestinationKind, Direction, Region, type Destination } from '../wm/core'
import type { PlaceInput } from './contract'
import type { Arguments } from './declaration'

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
