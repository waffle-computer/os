import type {
  ConfigureSerial,
  LayoutModeValue,
  ResizeEdgeValue,
  ViewportMetrics,
  WindowConstraints,
  WindowKindValue,
  WindowRect,
  WindowStateKeyValue,
  WindowStateSet,
} from '../contract'
import type { Size } from './geometry'
import type { DismissReasonValue, LayerEntry } from './layers'
import type { SplitAxisValue } from './layout-tiling'
import type { ShellModeValue } from './model'

export const WmCommandKind = {
  AddWindow: 'add-window',
  UpdateWindow: 'update-window',
  CommitSize: 'commit-size',
  StateRequest: 'state-request',
  RemoveWindow: 'remove-window',
  Focus: 'focus',
  FocusAdjacent: 'focus-adjacent',
  Step: 'step',
  Place: 'place',
  Swap: 'swap',
  Size: 'size',
  Close: 'close',
  ToggleState: 'toggle-state',
  BeginResize: 'begin-resize',
  PointerDelta: 'pointer-delta',
  EndInteraction: 'end-interaction',
  CancelInteraction: 'cancel-interaction',
  SetLayout: 'set-layout',
  SetViewport: 'set-viewport',
  SetShell: 'set-shell',
  SetConsoleAvailable: 'set-console-available',
  OpenLayer: 'open-layer',
  DismissLayer: 'dismiss-layer',
  LayerEscape: 'layer-escape',
  LayerOutsidePress: 'layer-outside-press',
  CreateWorkspace: 'create-workspace',
  SelectWorkspace: 'select-workspace',
  RemoveWorkspace: 'remove-workspace',
  MoveToWorkspace: 'move-to-workspace',
  ReorderWorkspace: 'reorder-workspace',
  AttachOutput: 'attach-output',
  DetachOutput: 'detach-output',
  MoveToOutput: 'move-to-output',
  Restore: 'restore',
  DiscardPendingRestore: 'discard-pending-restore',
} as const

export type WmCommandKindValue = (typeof WmCommandKind)[keyof typeof WmCommandKind]

/** A way to go from a window, or a side of one. */
export const Direction = {
  Left: 'left',
  Right: 'right',
  Up: 'up',
  Down: 'down',
} as const

export type DirectionValue = (typeof Direction)[keyof typeof Direction]

/** A part of the desktop that has a name. */
export const Region = {
  LeftHalf: 'left-half',
  RightHalf: 'right-half',
  TopHalf: 'top-half',
  BottomHalf: 'bottom-half',
  TopLeftQuarter: 'top-left-quarter',
  TopRightQuarter: 'top-right-quarter',
  BottomLeftQuarter: 'bottom-left-quarter',
  BottomRightQuarter: 'bottom-right-quarter',
  LeftThird: 'left-third',
  CenterThird: 'center-third',
  RightThird: 'right-third',
} as const

export type RegionValue = (typeof Region)[keyof typeof Region]

export const DestinationKind = {
  Beside: 'beside',
  Region: 'region',
  Position: 'position',
} as const

/** Where `Place` puts a window. */
export type Destination =
  | {
      readonly kind: typeof DestinationKind.Beside
      readonly windowId: string
      readonly side: DirectionValue
    }
  | { readonly kind: typeof DestinationKind.Region; readonly region: RegionValue }
  | {
      /** The top left corner of a window that floats: the one place that is named in pixels. */
      readonly kind: typeof DestinationKind.Position
      readonly x: number
      readonly y: number
    }

/** One place that way, or one step where windows float. */
export interface StepCommand {
  readonly kind: typeof WmCommandKind.Step
  readonly id: string
  readonly direction: DirectionValue
}

export interface PlaceCommand {
  readonly kind: typeof WmCommandKind.Place
  readonly id: string
  readonly to: Destination
}

/** Trades places with the window `other`. */
export interface SwapCommand {
  readonly kind: typeof WmCommandKind.Swap
  readonly id: string
  readonly other: string
}

/** One step wider or narrower (`Horizontal`), or taller or shorter (`Vertical`). */
export interface SizeCommand {
  readonly kind: typeof WmCommandKind.Size
  readonly id: string
  readonly axis: SplitAxisValue
  readonly delta: -1 | 1
}

/**
 * Moves or sizes a window, whoever asks: a shortcut, the phone's picker or a drag. These name
 * windows, directions and places, and the window's layout decides what they do.
 * `WmEngine.check` says whether one can run. None changes focus.
 */
export type ArrangeCommand = StepCommand | PlaceCommand | SwapCommand | SizeCommand

/** What a drag ends in. */
export type DropCommand = PlaceCommand | SwapCommand

/** What letting a dragged window go where it is does. */
export interface Drop {
  readonly command: DropCommand
  /**
   * The place to mark, in the coordinates windows are laid out in, or `null` where the window
   * itself shows it.
   */
  readonly hint: WindowRect | null
}

export interface AddWindowCommand {
  readonly kind: typeof WmCommandKind.AddWindow
  readonly id: string
  readonly windowKind: WindowKindValue
  readonly output?: string
  readonly restoreKey?: string | null
  readonly parentId?: string | null
  readonly title?: string
  readonly appId?: string
  /** Client pixels, excluding the title. A zero limit restores the default. */
  readonly contentConstraints?: Partial<WindowConstraints>
  readonly committed?: Size
  readonly requested?: Partial<WindowStateSet>
  /** A client state request arrived before the window mapped and still needs its reply. */
  readonly stateReply?: boolean
  /** Defaults to true. */
  readonly focus?: boolean
}

export interface UpdateWindowCommand {
  readonly kind: typeof WmCommandKind.UpdateWindow
  readonly id: string
  readonly parentId?: string | null
  readonly title?: string
  readonly appId?: string
  /** Client pixels, excluding the title. A zero limit restores the default. */
  readonly contentConstraints?: Partial<WindowConstraints>
}

export interface BeginResizeCommand {
  readonly kind: typeof WmCommandKind.BeginResize
  readonly id: string
  readonly edge: ResizeEdgeValue
}

/** Workspace identities are local to an output. Creation selects the new desktop. Only an
 * empty workspace with a surviving neighbour can be removed. */
export type WorkspaceCommand = {
  readonly output: string
  readonly workspaceId: string
} & (
  | { readonly kind: typeof WmCommandKind.CreateWorkspace }
  | { readonly kind: typeof WmCommandKind.SelectWorkspace }
  | { readonly kind: typeof WmCommandKind.RemoveWorkspace }
  | {
      readonly kind: typeof WmCommandKind.ReorderWorkspace
      /** Final position in the switcher, from zero. */
      readonly index: number
    }
)

export type WmCommand =
  | WorkspaceCommand
  | {
      /** Move within the window's output, leaving the current workspace selected. */
      readonly kind: typeof WmCommandKind.MoveToWorkspace
      readonly windowId: string
      readonly workspaceId: string
    }
  | AddWindowCommand
  | UpdateWindowCommand
  | {
      readonly kind: typeof WmCommandKind.CommitSize
      readonly id: string
      readonly width: number
      readonly height: number
      /** The serial of the last configure the client had acknowledged when it committed. */
      readonly answers: ConfigureSerial
    }
  | {
      readonly kind: typeof WmCommandKind.StateRequest
      readonly id: string
      readonly state: WindowStateKeyValue
      readonly value: boolean
    }
  | { readonly kind: typeof WmCommandKind.RemoveWindow; readonly id: string }
  | {
      /** Bring a window on the selected workspace to the front, restoring it if minimized.
       * To activate a window elsewhere, select its workspace first. */
      readonly kind: typeof WmCommandKind.Focus
      readonly id: string
      /** The user did not pick it just now, so what is open above the windows stays. */
      readonly keepLayers?: boolean
    }
  | { readonly kind: typeof WmCommandKind.FocusAdjacent; readonly delta: -1 | 1 }
  | ArrangeCommand
  | { readonly kind: typeof WmCommandKind.Close; readonly id: string }
  | {
      readonly kind: typeof WmCommandKind.ToggleState
      readonly id: string
      readonly state: WindowStateKeyValue
    }
  | BeginResizeCommand
  | { readonly kind: typeof WmCommandKind.PointerDelta; readonly dx: number; readonly dy: number }
  | { readonly kind: typeof WmCommandKind.EndInteraction }
  | { readonly kind: typeof WmCommandKind.CancelInteraction }
  | {
      readonly kind: typeof WmCommandKind.SetLayout
      readonly output: string
      readonly layout: LayoutModeValue
    }
  | {
      readonly kind: typeof WmCommandKind.SetViewport
      readonly output: string
      readonly viewport: ViewportMetrics
    }
  | { readonly kind: typeof WmCommandKind.SetShell; readonly shell: ShellModeValue }
  | { readonly kind: typeof WmCommandKind.SetConsoleAvailable; readonly available: boolean }
  | { readonly kind: typeof WmCommandKind.OpenLayer; readonly layer: LayerEntry }
  | {
      readonly kind: typeof WmCommandKind.DismissLayer
      readonly id: string
      readonly reason: DismissReasonValue
    }
  | { readonly kind: typeof WmCommandKind.LayerEscape }
  | {
      readonly kind: typeof WmCommandKind.LayerOutsidePress
      readonly insideLayerIds: readonly string[]
      /** When provided, limits dismissal to layers in this set (e.g. a secondary document's layers). */
      readonly scopeLayerIds?: readonly string[]
    }
  | {
      readonly kind: typeof WmCommandKind.AttachOutput
      readonly id: string
      readonly viewport: ViewportMetrics
    }
  | { readonly kind: typeof WmCommandKind.DetachOutput; readonly id: string }
  | {
      readonly kind: typeof WmCommandKind.MoveToOutput
      readonly windowId: string
      readonly output: string
    }
  /** `snapshot` is untrusted; the engine validates it and ignores an invalid one. */
  | { readonly kind: typeof WmCommandKind.Restore; readonly snapshot: unknown }
  | { readonly kind: typeof WmCommandKind.DiscardPendingRestore }
