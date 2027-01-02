import type { ModifierMasks } from '../wm'
import type { ConfigureSerial, WindowStateKeyValue } from '../wm/core'
import type {
  CommittedWebGpuBufferSnapshot,
  GpuKey,
  GpuTarget,
  OutputConfig,
  PointerLockOutcomeValue,
  PointerLockTarget,
  PopupPlacement,
  PopupPlacementRequest,
  PopupStateSnapshot,
  Rect,
  SelectionOfferEvent,
  SubsurfaceLink,
  SubsurfaceSnapshot,
  TextInputCommitPayload,
  TextInputStateEvent,
  ToplevelRegistration,
  ToplevelStateSnapshot,
} from './ports'
import type { AcceptedSocket } from './local-port'
import type { RelativeMotion } from './pointer-constraints'
import type { ToplevelConfigureSpec } from './xdg'

export const WorkerInType = {
  Init: 'init',
  InputEnabled: 'input-enabled',
  GpuBound: 'gpu-bound',
  GpuPublished: 'gpu-published',
  GpuRevoked: 'gpu-revoked',
  FrameTick: 'frame-tick',
  ConfigureToplevel: 'configure-toplevel',
  CloseToplevel: 'close-toplevel',
  PopupPlaced: 'popup-placed',
  DismissPopups: 'dismiss-popups',
  PointerEnter: 'pointer-enter',
  PointerMotion: 'pointer-motion',
  PointerButton: 'pointer-button',
  PointerAxis: 'pointer-axis',
  PointerLeave: 'pointer-leave',
  PointerLockOutcome: 'pointer-lock-outcome',
  PointerLockEscape: 'pointer-lock-escape',
  TouchDown: 'touch-down',
  TouchMotion: 'touch-motion',
  TouchUp: 'touch-up',
  TouchCancel: 'touch-cancel',
  Keymap: 'keymap',
  KeyboardEnter: 'keyboard-enter',
  KeyboardModifiers: 'keyboard-modifiers',
  KeyboardKey: 'keyboard-key',
  KeyboardLeave: 'keyboard-leave',
  TextInputCommit: 'text-input-commit',
  SetHostSelection: 'set-host-selection',
  ReadSelection: 'read-selection',
  CancelSelectionTransfers: 'cancel-selection-transfers',
  OutputUpdate: 'output-update',
  PageVisibility: 'page-visibility',
  SurfaceFullRefresh: 'surface-full-refresh',
  CommitDone: 'commit-done',
  Dispose: 'dispose',
} as const

export const WorkerOutType = {
  Ready: 'ready',
  StationaryProbe: 'stationary-probe',
  InputResumed: 'input-resumed',
  GpuBind: 'gpu-bind',
  GpuUnbind: 'gpu-unbind',
  GpuAbandon: 'gpu-abandon',
  ToplevelRegistered: 'toplevel-registered',
  ToplevelUpdated: 'toplevel-updated',
  ToplevelStateRequested: 'toplevel-state-requested',
  ToplevelUnmapped: 'toplevel-unmapped',
  ToplevelMoveRequested: 'toplevel-move-requested',
  ToplevelResizeRequested: 'toplevel-resize-requested',
  PopupRegistered: 'popup-registered',
  PopupPlacementRequested: 'popup-placement-requested',
  PopupUnmapped: 'popup-unmapped',
  SurfaceCommit: 'surface-commit',
  SurfaceTreeCommit: 'surface-tree-commit',
  SubsurfaceRemoved: 'subsurface-removed',
  SurfaceRetired: 'surface-retired',
  CursorUpdated: 'cursor-updated',
  FrameTickNeeded: 'frame-tick-needed',
  PointerLockRequest: 'pointer-lock-request',
  PointerLockCancel: 'pointer-lock-cancel',
  TextInputState: 'text-input-state',
  TouchCancelSettled: 'touch-cancel-settled',
  SelectionChanged: 'selection-changed',
  SelectionReadResult: 'selection-read-result',
  ClientDisconnected: 'client-disconnected',
  Error: 'error',
} as const

export const PixelFormatName = {
  Xrgb8888: 'xrgb8888',
  Argb8888: 'argb8888',
} as const

export type PixelFormatNameValue = (typeof PixelFormatName)[keyof typeof PixelFormatName]

export interface PackedDamageRect extends Rect {
  readonly byteOffset: number
  readonly stride: number
}

export interface SurfaceCommitPayload {
  readonly gpu?: CommittedWebGpuBufferSnapshot
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly commitSeq: number
  readonly logicalWidth: number
  readonly logicalHeight: number
  readonly bufferWidth: number
  readonly bufferHeight: number
  readonly format: PixelFormatNameValue
  readonly pixels: ArrayBuffer | null
  readonly packedRects: readonly PackedDamageRect[]
  readonly fullFrame: boolean
  /** The page does not get the frame that this is about, and keeps the last one as it is. */
  readonly frameMissing: boolean
  readonly unmapped: boolean
  readonly inputRegion: readonly Rect[] | null
  readonly subsurfacesBelow: readonly SubsurfaceSnapshot[]
  readonly subsurfacesAbove: readonly SubsurfaceSnapshot[]
  /**
   * What the client set as its window. `null` stands for all that the surface's tree covers, which
   * only the page can tell: the worker may be ahead of what is on screen.
   */
  readonly windowGeometry: Rect | null
  readonly answers: ConfigureSerial
  /** Where a popup goes with this commit, or `null` if it stays. */
  readonly popupGeometry: Rect | null
  readonly hasFrameCallbacks: boolean
}

export interface CursorImagePayload {
  readonly connectionGen: number
  readonly hidden: boolean
  readonly hotspotX: number
  readonly hotspotY: number
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly format: PixelFormatNameValue
  readonly pixels: ArrayBuffer | null
}

/** The surface that the page queued input for. Its id alone may have changed hands. */
export interface InputTarget {
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
}

/** A subsurface can outlive the window or popup where the page hit it. */
export interface HitTarget extends InputTarget {
  readonly rootIncarnation: number
  /** Reattaching any ancestor under the same root creates a link newer than all the old ones. */
  readonly newestLink: number
}

/** A window that the page talks to. Its `xdg_toplevel` id alone may name another one by then. */
export interface ToplevelTarget {
  readonly connectionGen: number
  readonly toplevelId: number
  readonly toplevelIncarnation: number
}

export type WorkerInMessage =
  | {
      readonly type: typeof WorkerInType.InputEnabled
      readonly enabled: boolean
      readonly timeMs: number
    }
  | (GpuKey & { readonly type: typeof WorkerInType.GpuBound; readonly bindingId: number })
  | (GpuKey & { readonly type: typeof WorkerInType.GpuRevoked; readonly reason: number })
  | (GpuKey & {
      readonly type: typeof WorkerInType.GpuPublished
      readonly ticket: number
      readonly timestampMs: number
    })
  | {
      readonly type: typeof WorkerInType.Init
      readonly webGpuCapable?: boolean
      readonly stationary?: boolean
      readonly listenerPort: MessagePort
      readonly readRectsPort: MessagePort
      readonly output: OutputConfig
      readonly accepted?: readonly AcceptedSocket[]
    }
  | {
      /** What the keyboard types from here on. `handle` names a file with an XKB keymap. */
      readonly type: typeof WorkerInType.Keymap
      readonly handle: string
      readonly size: number
    }
  | { readonly type: typeof WorkerInType.FrameTick; readonly timestampMs: number }
  | (ToplevelTarget & {
      readonly type: typeof WorkerInType.ConfigureToplevel
      readonly configure: ToplevelConfigureSpec
    })
  | (ToplevelTarget & { readonly type: typeof WorkerInType.CloseToplevel })
  | { readonly type: typeof WorkerInType.PopupPlaced; readonly placement: PopupPlacement }
  | (InputTarget & { readonly type: typeof WorkerInType.DismissPopups })
  | (HitTarget & {
      readonly type: typeof WorkerInType.PointerEnter
      readonly x: number
      readonly y: number
    })
  | (HitTarget & {
      readonly type: typeof WorkerInType.PointerMotion
      readonly timeMs: number
      readonly x: number
      readonly y: number
      readonly relative?: RelativeMotion
    })
  | (HitTarget & {
      readonly type: typeof WorkerInType.PointerButton
      readonly pressId?: number
      readonly timeMs: number
      readonly button: number
      readonly state: number
    })
  | (HitTarget & {
      readonly type: typeof WorkerInType.PointerAxis
      readonly timeMs: number
      readonly axis: number
      readonly value: number
      readonly discrete: number
      readonly source: number
    })
  // Leaves and touch endings finish what the client already received, even after unmap.
  | {
      readonly type: typeof WorkerInType.PointerLeave
      readonly connectionGen: number
      readonly surfaceId: number
    }
  | {
      readonly type: typeof WorkerInType.PointerLockOutcome
      readonly connectionGen: number
      readonly token: number
      readonly outcome: PointerLockOutcomeValue
    }
  | { readonly type: typeof WorkerInType.PointerLockEscape; readonly connectionGen: number }
  | (HitTarget & {
      readonly type: typeof WorkerInType.TouchDown
      readonly pressId?: number
      readonly timeMs: number
      readonly touchId: number
      readonly x: number
      readonly y: number
    })
  | (HitTarget & {
      readonly type: typeof WorkerInType.TouchMotion
      readonly timeMs: number
      readonly touchId: number
      readonly x: number
      readonly y: number
    })
  | {
      readonly type: typeof WorkerInType.TouchUp
      readonly connectionGen: number
      readonly timeMs: number
      readonly touchId: number
    }
  | {
      readonly type: typeof WorkerInType.TouchCancel
      readonly connectionGen: number
      readonly touchIds: readonly number[]
      readonly token: number
    }
  | (InputTarget & {
      readonly type: typeof WorkerInType.KeyboardEnter
      readonly keys: readonly number[]
      readonly modifiers: ModifierMasks
      readonly focusGen: number
    })
  | (InputTarget & {
      readonly type: typeof WorkerInType.KeyboardModifiers
      readonly depressed: number
      readonly latched: number
      readonly locked: number
      readonly group: number
    })
  | (InputTarget & {
      readonly type: typeof WorkerInType.KeyboardKey
      readonly timeMs: number
      readonly key: number
      readonly state: number
    })
  | {
      readonly type: typeof WorkerInType.KeyboardLeave
      readonly connectionGen: number
      readonly surfaceId: number
    }
  | (InputTarget & {
      readonly type: typeof WorkerInType.TextInputCommit
      readonly focusGen: number
      readonly commit: TextInputCommitPayload
    })
  | {
      readonly type: typeof WorkerInType.SetHostSelection
      readonly text: string | null
    }
  | {
      readonly type: typeof WorkerInType.ReadSelection
      readonly requestId: number
      readonly mimeType: string
    }
  | { readonly type: typeof WorkerInType.CancelSelectionTransfers }
  | {
      readonly type: typeof WorkerInType.OutputUpdate
      readonly output: Partial<OutputConfig>
    }
  | { readonly type: typeof WorkerInType.PageVisibility; readonly isHidden: boolean }
  | {
      readonly type: typeof WorkerInType.SurfaceFullRefresh
      readonly connectionGen: number
      readonly surfaceId: number
      readonly surfaceIncarnation: number
    }
  /** The page has shown a commit, or never will. */
  | { readonly type: typeof WorkerInType.CommitDone; readonly commitId: number }
  | { readonly type: typeof WorkerInType.Dispose }

export const StationaryPhase = {
  Read: 'read',
  Pixels: 'pixels',
  Pass: 'pass',
  Done: 'done',
} as const

export interface StationaryProbe {
  readonly type: typeof WorkerOutType.StationaryProbe
  readonly phase: (typeof StationaryPhase)[keyof typeof StationaryPhase]
  /** Same value as commitId. Only actual updates carry commitId and require an acknowledgement. */
  readonly updateId: number
  readonly surfaces: readonly (InputTarget & { readonly commitSeq: number })[]
  readonly bytes: number
}

export type WorkerOutMessage =
  | StationaryProbe
  | { readonly type: typeof WorkerOutType.InputResumed }
  | (GpuTarget & { readonly type: typeof WorkerOutType.GpuBind })
  | (GpuKey & { readonly type: typeof WorkerOutType.GpuUnbind })
  | (GpuKey & { readonly type: typeof WorkerOutType.GpuAbandon; readonly ticket: number })
  | { readonly type: typeof WorkerOutType.Ready }
  | {
      readonly type: typeof WorkerOutType.ToplevelRegistered
      readonly registration: ToplevelRegistration
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelUpdated
      readonly snapshot: ToplevelStateSnapshot
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelStateRequested
      readonly connectionGen: number
      readonly toplevelId: number
      readonly state: WindowStateKeyValue
      readonly value: boolean
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelUnmapped
      readonly connectionGen: number
      readonly toplevelId: number
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelMoveRequested
      readonly connectionGen: number
      readonly toplevelId: number
      readonly pressId: number
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelResizeRequested
      readonly connectionGen: number
      readonly toplevelId: number
      readonly pressId: number
      readonly edges: number
    }
  | {
      readonly type: typeof WorkerOutType.PopupRegistered
      readonly snapshot: PopupStateSnapshot
    }
  | {
      /** The page answers with `PopupPlaced`. */
      readonly type: typeof WorkerOutType.PopupPlacementRequested
      readonly request: PopupPlacementRequest
    }
  | {
      readonly type: typeof WorkerOutType.PopupUnmapped
      readonly connectionGen: number
      readonly popupId: number
    }
  | {
      /** The surface's next commit follows once the page has said `CommitDone` to this one. */
      readonly type: typeof WorkerOutType.SurfaceCommit
      readonly commitId: number
      readonly payload: SurfaceCommitPayload
    }
  | {
      /** The same for several surfaces, whose frames show together. */
      readonly type: typeof WorkerOutType.SurfaceTreeCommit
      readonly commitId: number
      readonly group: number
      readonly updates: readonly SurfaceCommitPayload[]
    }
  | {
      /** Hides the surface at once, ahead of commits that still wait. */
      readonly type: typeof WorkerOutType.SubsurfaceRemoved
      readonly connectionGen: number
      readonly subsurface: SubsurfaceLink
    }
  | {
      /** The last message about the surface. */
      readonly type: typeof WorkerOutType.SurfaceRetired
      readonly connectionGen: number
      readonly surfaceId: number
      readonly surfaceIncarnation: number
    }
  /** A surface waits for a frame callback, and no commit on the page says so. */
  | { readonly type: typeof WorkerOutType.FrameTickNeeded }
  | {
      readonly type: typeof WorkerOutType.CursorUpdated
      readonly cursor: CursorImagePayload
    }
  | (PointerLockTarget & { readonly type: typeof WorkerOutType.PointerLockRequest })
  | {
      readonly type: typeof WorkerOutType.PointerLockCancel
      readonly connectionGen: number
      readonly token: number
    }
  | {
      readonly type: typeof WorkerOutType.TextInputState
      readonly event: TextInputStateEvent
      readonly surfaceIncarnation: number | null
      readonly focusGen: number
    }
  | {
      readonly type: typeof WorkerOutType.TouchCancelSettled
      readonly connectionGen: number
      readonly token: number
      readonly cancelled: boolean
    }
  | {
      readonly type: typeof WorkerOutType.SelectionChanged
      readonly event: SelectionOfferEvent
    }
  | {
      readonly type: typeof WorkerOutType.SelectionReadResult
      readonly requestId: number
      readonly ok: boolean
      readonly text?: string
      readonly error?: string
    }
  | {
      readonly type: typeof WorkerOutType.ClientDisconnected
      readonly connectionGen: number
    }
  | {
      readonly type: typeof WorkerOutType.Error
      readonly message: string
    }
