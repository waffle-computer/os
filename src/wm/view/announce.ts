import { LayoutMode, type LayoutModeValue } from '../contract'
import {
  ArrangeResultKind,
  Refusal,
  type ArrangeReport,
  type ArrangeResult,
  type RefusalValue,
} from '../engine/arrange'
import {
  DestinationKind,
  Direction,
  Region,
  WmCommandKind,
  type ArrangeCommand,
  type DirectionValue,
  type RegionValue,
} from '../engine/commands'
import type { WmFrame } from '../engine/frame'
import { SplitAxis } from '../engine/layout-tiling'
import { MAIN_OUTPUT, Presentation, ShellMode } from '../engine/model'

type Arranged = Exclude<ArrangeResult, { readonly kind: typeof ArrangeResultKind.Refused }>

const TOWARD: Readonly<Record<DirectionValue, string>> = {
  [Direction.Left]: 'left',
  [Direction.Right]: 'right',
  [Direction.Up]: 'up',
  [Direction.Down]: 'down',
}

const BESIDE: Readonly<Record<DirectionValue, string>> = {
  [Direction.Left]: 'left of',
  [Direction.Right]: 'right of',
  [Direction.Up]: 'above',
  [Direction.Down]: 'below',
}

const REGION: Readonly<Record<RegionValue, string>> = {
  [Region.LeftHalf]: 'left half',
  [Region.RightHalf]: 'right half',
  [Region.TopHalf]: 'top half',
  [Region.BottomHalf]: 'bottom half',
  [Region.TopLeftQuarter]: 'top left quarter',
  [Region.TopRightQuarter]: 'top right quarter',
  [Region.BottomLeftQuarter]: 'bottom left quarter',
  [Region.BottomRightQuarter]: 'bottom right quarter',
  [Region.LeftThird]: 'left third',
  [Region.CenterThird]: 'center third',
  [Region.RightThird]: 'right third',
}

const LAYOUT: Readonly<Record<LayoutModeValue, string>> = {
  [LayoutMode.Floating]: 'in Floating',
  [LayoutMode.Scrolling]: 'in Scrolling',
  [LayoutMode.Tiling]: 'in Tiling',
}

/** What screen readers say became of an arrange command, in the `frame` that shows it. */
export function describeReport({ command, result }: ArrangeReport, frame: WmFrame): string {
  const label = (id: string) => frame.windows.get(id)?.label ?? id
  if (result.kind === ArrangeResultKind.Refused) {
    return describeRefusal(result.reason, command, label(command.id), frame)
  }
  return describeArranged(result, label(command.id), label)
}

function describeArranged(result: Arranged, name: string, label: (id: string) => string): string {
  switch (result.kind) {
    case ArrangeResultKind.Ordered:
      return `${name}, ${result.place} of ${result.count}`
    case ArrangeResultKind.Swapped:
      return `${name} swapped with ${label(result.other)}`
    case ArrangeResultKind.Beside:
      return `${name} ${BESIDE[result.side]} ${label(result.other)}`
    case ArrangeResultKind.Region:
      return `${name}, ${REGION[result.region]}`
    case ArrangeResultKind.Moved:
      return result.direction === null
        ? `${name} moved`
        : `${name} moved ${TOWARD[result.direction]}`
    case ArrangeResultKind.Sized: {
      const dimension = result.axis === SplitAxis.Horizontal ? 'wide' : 'tall'
      return `${name}, ${Math.round(result.share * 100)}% ${dimension}`
    }
  }
}

function describeRefusal(
  reason: RefusalValue,
  command: ArrangeCommand,
  name: string,
  frame: WmFrame,
): string {
  switch (reason) {
    case Refusal.WrongLayout:
      return `Not available ${whereIs(command.id, frame)}`
    case Refusal.NothingThere:
      return `Nothing ${sideOf(command)} ${name}`
    case Refusal.AlreadyThere:
      return `${name} is already there`
    case Refusal.AtLimit:
      return `${name} can't ${furtherOf(command)}`
    case Refusal.Filled:
      return 'Not available while a window is maximized or full screen'
    case Refusal.Closed:
      return 'That window is closed'
  }
}

/** How windows are laid out where window `id` is. */
function whereIs(id: string, frame: WmFrame): string {
  if (frame.shell === ShellMode.Console) return 'in Console mode'
  const output = frame.outputs.get(frame.windows.get(id)?.output ?? MAIN_OUTPUT)!
  return output.presentation === Presentation.Single ? 'on a phone' : LAYOUT[output.layout]
}

/** Where the command looked for another window. */
function sideOf(command: ArrangeCommand): string {
  if (command.kind === WmCommandKind.Step) return BESIDE[command.direction]
  if (command.kind !== WmCommandKind.Place) return 'beside'
  return command.to.kind === DestinationKind.Beside ? BESIDE[command.to.side] : 'beside'
}

/** What the window would have to do more of. */
function furtherOf(command: ArrangeCommand): string {
  if (command.kind === WmCommandKind.Step) return `move further ${TOWARD[command.direction]}`
  if (command.kind !== WmCommandKind.Size) return 'move there'
  if (command.axis === SplitAxis.Horizontal) return command.delta > 0 ? 'get wider' : 'get narrower'
  return command.delta > 0 ? 'get taller' : 'get shorter'
}
