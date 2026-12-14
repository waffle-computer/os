import type {
  CursorUpdateEvent,
  OutputConfig,
  Rect,
  SubsurfaceSnapshot,
  ToplevelStateSnapshot,
} from './ports'

export const WorkerInType = {
  Init: 'init',
  FrameTick: 'frame-tick',
  ConfigureToplevel: 'configure-toplevel',
  CloseToplevel: 'close-toplevel',
  PointerEnter: 'pointer-enter',
  PointerMotion: 'pointer-motion',
  PointerButton: 'pointer-button',
  PointerLeave: 'pointer-leave',
  KeyboardEnter: 'keyboard-enter',
  KeyboardKey: 'keyboard-key',
  KeyboardLeave: 'keyboard-leave',
  OutputUpdate: 'output-update',
  SurfaceFullRefresh: 'surface-full-refresh',
  Dispose: 'dispose',
} as const

export const WorkerOutType = {
  Ready: 'ready',
  ToplevelRegistered: 'toplevel-registered',
  ToplevelUpdated: 'toplevel-updated',
  ToplevelUnmapped: 'toplevel-unmapped',
  SurfaceCommit: 'surface-commit',
  SurfaceTreeCommit: 'surface-tree-commit',
  CursorUpdated: 'cursor-updated',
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
  readonly unmapped: boolean
  readonly subsurfacesBelow: readonly SubsurfaceSnapshot[]
  readonly subsurfacesAbove: readonly SubsurfaceSnapshot[]
  readonly windowGeometry: Rect | null
  readonly hasFrameCallbacks: boolean
}

export type WorkerInMessage =
  | {
      readonly type: typeof WorkerInType.Init
      readonly listenerPort: MessagePort
      readonly readRectsPort: MessagePort
      readonly output: OutputConfig
    }
  | { readonly type: typeof WorkerInType.FrameTick; readonly timestampMs: number }
  | {
      readonly type: typeof WorkerInType.ConfigureToplevel
      readonly connectionGen: number
      readonly toplevelId: number
      readonly width: number
      readonly height: number
      readonly states: readonly number[]
    }
  | {
      readonly type: typeof WorkerInType.CloseToplevel
      readonly connectionGen: number
      readonly toplevelId: number
    }
  | {
      readonly type: typeof WorkerInType.PointerEnter
      readonly connectionGen: number
      readonly surfaceId: number
      readonly x: number
      readonly y: number
    }
  | {
      readonly type: typeof WorkerInType.PointerMotion
      readonly connectionGen: number
      readonly timeMs: number
      readonly x: number
      readonly y: number
    }
  | {
      readonly type: typeof WorkerInType.PointerButton
      readonly connectionGen: number
      readonly timeMs: number
      readonly button: number
      readonly state: number
    }
  | {
      readonly type: typeof WorkerInType.PointerLeave
      readonly connectionGen: number
      readonly surfaceId: number
    }
  | {
      readonly type: typeof WorkerInType.KeyboardEnter
      readonly connectionGen: number
      readonly surfaceId: number
      readonly keys: readonly number[]
    }
  | {
      readonly type: typeof WorkerInType.KeyboardKey
      readonly connectionGen: number
      readonly timeMs: number
      readonly key: number
      readonly state: number
    }
  | {
      readonly type: typeof WorkerInType.KeyboardLeave
      readonly connectionGen: number
      readonly surfaceId: number
    }
  | {
      readonly type: typeof WorkerInType.OutputUpdate
      readonly output: Partial<OutputConfig>
    }
  | {
      readonly type: typeof WorkerInType.SurfaceFullRefresh
      readonly connectionGen: number
      readonly surfaceId: number
      readonly surfaceIncarnation: number
    }
  | { readonly type: typeof WorkerInType.Dispose }

export type WorkerOutMessage =
  | { readonly type: typeof WorkerOutType.Ready }
  | {
      readonly type: typeof WorkerOutType.ToplevelRegistered
      readonly snapshot: ToplevelStateSnapshot
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelUpdated
      readonly snapshot: ToplevelStateSnapshot
    }
  | {
      readonly type: typeof WorkerOutType.ToplevelUnmapped
      readonly connectionGen: number
      readonly toplevelId: number
    }
  | {
      readonly type: typeof WorkerOutType.SurfaceCommit
      readonly payload: SurfaceCommitPayload
    }
  | {
      readonly type: typeof WorkerOutType.SurfaceTreeCommit
      readonly group: number
      readonly revision: number
      readonly updates: readonly SurfaceCommitPayload[]
    }
  | {
      readonly type: typeof WorkerOutType.CursorUpdated
      readonly event: CursorUpdateEvent
    }
  | {
      readonly type: typeof WorkerOutType.ClientDisconnected
      readonly connectionGen: number
    }
  | {
      readonly type: typeof WorkerOutType.Error
      readonly message: string
    }
