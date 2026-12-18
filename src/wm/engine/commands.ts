import type {
  ConfigureSerial,
  LayoutModeValue,
  ResizeEdgeValue,
  ViewportMetrics,
  WindowConstraints,
  WindowKindValue,
  WindowStateKeyValue,
  WindowStateSet,
} from '../contract'
import type { Size } from './geometry'
import type { DismissReasonValue, LayerEntry } from './layers'
import type { ShellModeValue } from './model'

export const WmCommandKind = {
  AddWindow: 'add-window',
  UpdateWindow: 'update-window',
  CommitSize: 'commit-size',
  StateRequest: 'state-request',
  RemoveWindow: 'remove-window',
  Focus: 'focus',
  FocusAdjacent: 'focus-adjacent',
  Reorder: 'reorder',
  Close: 'close',
  ToggleState: 'toggle-state',
  BeginMove: 'begin-move',
  BeginResize: 'begin-resize',
  PointerDelta: 'pointer-delta',
  EndInteraction: 'end-interaction',
  CancelInteraction: 'cancel-interaction',
  SetLayout: 'set-layout',
  SetViewport: 'set-viewport',
  SetShell: 'set-shell',
  OpenLayer: 'open-layer',
  DismissLayer: 'dismiss-layer',
  LayerEscape: 'layer-escape',
  LayerOutsidePress: 'layer-outside-press',
  AttachOutput: 'attach-output',
  DetachOutput: 'detach-output',
  MoveToOutput: 'move-to-output',
  Restore: 'restore',
  DiscardPendingRestore: 'discard-pending-restore',
} as const

export type WmCommandKindValue = (typeof WmCommandKind)[keyof typeof WmCommandKind]

export interface AddWindowCommand {
  readonly kind: typeof WmCommandKind.AddWindow
  readonly id: string
  readonly windowKind: WindowKindValue
  readonly output?: string
  readonly restoreKey?: string | null
  readonly parentId?: string | null
  readonly title?: string
  readonly appId?: string
  readonly constraints?: Partial<WindowConstraints>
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
  readonly constraints?: Partial<WindowConstraints>
}

export type WmCommand =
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
  | { readonly kind: typeof WmCommandKind.Focus; readonly id: string }
  | { readonly kind: typeof WmCommandKind.FocusAdjacent; readonly delta: -1 | 1 }
  | {
      readonly kind: typeof WmCommandKind.Reorder
      readonly id: string
      /** The window it goes before, or `null` for the end. One that has closed changes nothing. */
      readonly before: string | null
    }
  | { readonly kind: typeof WmCommandKind.Close; readonly id: string }
  | {
      readonly kind: typeof WmCommandKind.ToggleState
      readonly id: string
      readonly state: WindowStateKeyValue
    }
  | { readonly kind: typeof WmCommandKind.BeginMove; readonly id: string }
  | {
      readonly kind: typeof WmCommandKind.BeginResize
      readonly id: string
      readonly edge: ResizeEdgeValue
    }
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
