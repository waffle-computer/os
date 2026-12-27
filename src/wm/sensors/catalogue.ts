import {
  DestinationKind,
  Direction,
  Region,
  WmCommandKind,
  type ArrangeCommand,
  type DirectionValue,
  type RegionValue,
} from '../engine/commands'
import { SplitAxis, type SplitAxisValue } from '../engine/layout-tiling'

/** Commands the window manager binds. Names are namespaced so other owners' never collide. */
export const WmShortcut = {
  NewTerminal: 'wm.new-terminal',
  CloseFocused: 'wm.close-focused',
  FocusPrev: 'wm.focus-prev',
  FocusNext: 'wm.focus-next',
  CycleLayout: 'wm.cycle-layout',
  ToggleMaximize: 'wm.toggle-maximize',
  ToggleFullscreen: 'wm.toggle-fullscreen',
  /** The phone overview of app cards. */
  ToggleOverview: 'wm.toggle-overview',
} as const

export type WmShortcutValue = (typeof WmShortcut)[keyof typeof WmShortcut]

/** The ones that move or size a window. Places that need another window's name have no id. */
export const ArrangeAction = {
  StepLeft: 'wm.step-left',
  StepRight: 'wm.step-right',
  StepUp: 'wm.step-up',
  StepDown: 'wm.step-down',
  Narrower: 'wm.narrower',
  Wider: 'wm.wider',
  Shorter: 'wm.shorter',
  Taller: 'wm.taller',
  LeftHalf: 'wm.left-half',
  RightHalf: 'wm.right-half',
  TopHalf: 'wm.top-half',
  BottomHalf: 'wm.bottom-half',
  TopLeftQuarter: 'wm.top-left-quarter',
  TopRightQuarter: 'wm.top-right-quarter',
  BottomLeftQuarter: 'wm.bottom-left-quarter',
  BottomRightQuarter: 'wm.bottom-right-quarter',
  LeftThird: 'wm.left-third',
  CenterThird: 'wm.center-third',
  RightThird: 'wm.right-third',
} as const

export type ArrangeActionValue = (typeof ArrangeAction)[keyof typeof ArrangeAction]

/** The shell mode's context, at the root of every document's focus tree. */
export const WmKeyContext = {
  Desktop: 'Desktop',
  Console: 'Console',
} as const

export type WmKeyContextValue = (typeof WmKeyContext)[keyof typeof WmKeyContext]

/** One command as a person sees it: its name, and the shortcut that runs it. */
export interface CatalogueEntry {
  readonly id: WmShortcutValue | ArrangeActionValue
  readonly title: string
  /** `null` for one without a shortcut. */
  readonly keys: string | null
  /** The shell mode its shortcut works in; `null` for both. */
  readonly context: WmKeyContextValue | null
}

export interface ArrangeEntry extends CatalogueEntry {
  readonly id: ArrangeActionValue
  command(windowId: string): ArrangeCommand
}

function desktop(id: WmShortcutValue, title: string, keys: string): CatalogueEntry {
  return { id, title, keys, context: WmKeyContext.Desktop }
}

function arrange(
  id: ArrangeActionValue,
  title: string,
  keys: string | null,
  command: (windowId: string) => ArrangeCommand,
): ArrangeEntry {
  return { id, title, keys, context: WmKeyContext.Desktop, command }
}

function step(direction: DirectionValue): (id: string) => ArrangeCommand {
  return (id) => ({ kind: WmCommandKind.Step, id, direction })
}

function size(axis: SplitAxisValue, delta: -1 | 1): (id: string) => ArrangeCommand {
  return (id) => ({ kind: WmCommandKind.Size, id, axis, delta })
}

function placeIn(region: RegionValue): (id: string) => ArrangeCommand {
  return (id) => ({ kind: WmCommandKind.Place, id, to: { kind: DestinationKind.Region, region } })
}

/**
 * Window manager chords: explicit Alt+Shift on physical keys, so browser Ctrl/Meta shortcuts,
 * Alt+Arrow navigation and readline Alt bindings stay with the page and the terminal. Console
 * mode keeps focus stepping and close; it has no layouts or terminal windows.
 */
export const SHORTCUT_ENTRIES: readonly CatalogueEntry[] = [
  {
    id: WmShortcut.FocusPrev,
    title: 'Focus Previous Window',
    keys: 'Alt+Shift+[KeyH]',
    context: null,
  },
  { id: WmShortcut.FocusNext, title: 'Focus Next Window', keys: 'Alt+Shift+[KeyL]', context: null },
  { id: WmShortcut.CloseFocused, title: 'Close Window', keys: 'Alt+Shift+[KeyQ]', context: null },
  desktop(WmShortcut.NewTerminal, 'New Terminal', 'Alt+Shift+[Enter]'),
  desktop(WmShortcut.CycleLayout, 'Next Layout', 'Alt+Shift+[Space]'),
  desktop(WmShortcut.ToggleMaximize, 'Maximize', 'Alt+Shift+[KeyM]'),
  desktop(WmShortcut.ToggleFullscreen, 'Full Screen', 'Alt+Shift+[KeyF]'),
  desktop(WmShortcut.ToggleOverview, 'App Overview', 'Alt+Shift+[KeyO]'),
]

/** Each is one command for the window it is given, whoever asks for it. */
export const ARRANGE_ENTRIES: readonly ArrangeEntry[] = [
  arrange(ArrangeAction.StepLeft, 'Move Left', 'Alt+Shift+[ArrowLeft]', step(Direction.Left)),
  arrange(ArrangeAction.StepRight, 'Move Right', 'Alt+Shift+[ArrowRight]', step(Direction.Right)),
  arrange(ArrangeAction.StepUp, 'Move Up', 'Alt+Shift+[ArrowUp]', step(Direction.Up)),
  arrange(ArrangeAction.StepDown, 'Move Down', 'Alt+Shift+[ArrowDown]', step(Direction.Down)),
  arrange(
    ArrangeAction.Narrower,
    'Make Narrower',
    'Alt+Shift+[Minus]',
    size(SplitAxis.Horizontal, -1),
  ),
  arrange(ArrangeAction.Wider, 'Make Wider', 'Alt+Shift+[Equal]', size(SplitAxis.Horizontal, 1)),
  arrange(
    ArrangeAction.Shorter,
    'Make Shorter',
    'Alt+Shift+[BracketLeft]',
    size(SplitAxis.Vertical, -1),
  ),
  arrange(
    ArrangeAction.Taller,
    'Make Taller',
    'Alt+Shift+[BracketRight]',
    size(SplitAxis.Vertical, 1),
  ),
  arrange(ArrangeAction.LeftHalf, 'Left Half', null, placeIn(Region.LeftHalf)),
  arrange(ArrangeAction.RightHalf, 'Right Half', null, placeIn(Region.RightHalf)),
  arrange(ArrangeAction.TopHalf, 'Top Half', null, placeIn(Region.TopHalf)),
  arrange(ArrangeAction.BottomHalf, 'Bottom Half', null, placeIn(Region.BottomHalf)),
  arrange(ArrangeAction.TopLeftQuarter, 'Top Left Quarter', null, placeIn(Region.TopLeftQuarter)),
  arrange(
    ArrangeAction.TopRightQuarter,
    'Top Right Quarter',
    null,
    placeIn(Region.TopRightQuarter),
  ),
  arrange(
    ArrangeAction.BottomLeftQuarter,
    'Bottom Left Quarter',
    null,
    placeIn(Region.BottomLeftQuarter),
  ),
  arrange(
    ArrangeAction.BottomRightQuarter,
    'Bottom Right Quarter',
    null,
    placeIn(Region.BottomRightQuarter),
  ),
  arrange(ArrangeAction.LeftThird, 'Left Third', null, placeIn(Region.LeftThird)),
  arrange(ArrangeAction.CenterThird, 'Center Third', null, placeIn(Region.CenterThird)),
  arrange(ArrangeAction.RightThird, 'Right Third', null, placeIn(Region.RightThird)),
]

/** Every window manager command with a name: what shortcuts bind to and a command bar lists. */
export const WM_CATALOGUE: readonly CatalogueEntry[] = SHORTCUT_ENTRIES.concat(ARRANGE_ENTRIES)
